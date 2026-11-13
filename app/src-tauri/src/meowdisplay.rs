use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::{FileExt, MetadataExt};
use std::path::PathBuf;

pub(super) const LOG_PATH: &str = "Library/Logs/MeowDisplay/opendisplay.log";

#[cfg(target_os = "macos")]
pub(super) fn sender_pid() -> Option<i32> {
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;

    let bundle = NSString::from_str("com.raisecaterror.meowdisplay.mac");
    let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle);
    apps.firstObject()
        .map(|app| app.processIdentifier())
        .filter(|pid| *pid > 0)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn sender_pid() -> Option<i32> {
    None
}

pub(super) struct BoardSelection {
    path: PathBuf,
    log: Option<LogFile>,
    sender: Option<i32>,
    sessions: HashMap<String, Receiver>,
}

#[derive(PartialEq)]
enum LogRead {
    History,
    Live,
    AwaitSenderLaunch,
}

impl BoardSelection {
    pub(super) fn arm(path: PathBuf, sender: Option<i32>) -> Self {
        let mut board = Self {
            path,
            log: None,
            sender,
            sessions: HashMap::new(),
        };
        // A phone may already be connected when Dealerboard launches. Learn its mode,
        // but only a selection made after startup can move the user's window.
        board.read_new_lines(LogRead::History);
        board
    }

    pub(super) fn poll(&mut self, sender: Option<i32>) -> bool {
        let read = match (self.sender, sender) {
            (_, None) => LogRead::History,
            (Some(old), Some(new)) if old != new => LogRead::AwaitSenderLaunch,
            _ => LogRead::Live,
        };
        if sender != self.sender {
            self.sessions.clear();
            self.sender = sender;
        }
        self.read_new_lines(read);
        sender.is_some()
            && self
                .sessions
                .values()
                .any(|r| r.mode == Mode::PhoneWindows && r.board_seen)
    }

    fn read_new_lines(&mut self, mut read: LogRead) {
        let next = File::open(&self.path).and_then(LogFile::new);
        if let Some(log) = &mut self.log {
            // The final disconnect can land in the old file just before rotation.
            let _ = log.drain(&mut self.sessions, &mut read);
            if next
                .as_ref()
                .is_ok_and(|file| file.identity == log.identity)
            {
                return;
            }
        }
        if let Ok(mut log) = next {
            let _ = log.drain(&mut self.sessions, &mut read);
            self.log = Some(log);
        }
    }
}

struct LogFile {
    file: File,
    identity: (u64, u64),
    offset: u64,
    // A truncate-and-rewrite can reach the previous offset between two polls.
    tail: Vec<u8>,
}

impl LogFile {
    fn new(file: File) -> io::Result<Self> {
        let m = file.metadata()?;
        Ok(Self {
            file,
            identity: (m.dev(), m.ino()),
            offset: 0,
            tail: Vec::new(),
        })
    }

    fn drain(
        &mut self,
        sessions: &mut HashMap<String, Receiver>,
        read: &mut LogRead,
    ) -> io::Result<()> {
        let mut previous = [0; 64];
        let suffix = &mut previous[..self.tail.len()];
        let start = self.offset - suffix.len() as u64;
        if self.file.read_exact_at(suffix, start).is_err() || suffix != self.tail.as_slice() {
            self.offset = 0;
            self.tail.clear();
            sessions.clear();
        }
        let end = self.file.metadata()?.len();
        self.file.seek(SeekFrom::Start(self.offset))?;
        let mut reader = BufReader::new((&self.file).take(end.saturating_sub(self.offset)));
        let mut bytes = Vec::new();
        while reader.read_until(b'\n', &mut bytes)? > 0 && bytes.ends_with(b"\n") {
            if let Ok(line) = std::str::from_utf8(&bytes) {
                if let Some((_, message)) = line
                    .trim_end()
                    .strip_prefix('[')
                    .and_then(|s| s.split_once("] "))
                {
                    observe(sessions, message, read);
                }
            }
            self.offset += bytes.len() as u64;
            self.tail.clear();
            self.tail
                .extend_from_slice(&bytes[bytes.len().saturating_sub(64)..]);
            bytes.clear();
        }
        Ok(())
    }
}

#[derive(Default, PartialEq)]
enum Mode {
    #[default]
    Connecting,
    PhoneWindows,
    OtherWindows,
    Desktop,
}

#[derive(Default)]
struct Receiver {
    mode: Mode,
    board_seen: bool,
}

fn observe(sessions: &mut HashMap<String, Receiver>, message: &str, read: &mut LogRead) {
    // MeowDisplay warms the encoder at launch. Every marker means the sender restarted, so any
    // outstanding receiver records belong to a dead sender — including one that latched between
    // two launches inside a single poll window.
    if message.starts_with("encoder warm-up: status=") {
        sessions.clear();
        if *read == LogRead::AwaitSenderLaunch {
            *read = LogRead::Live;
        }
    }
    if *read == LogRead::AwaitSenderLaunch {
        return;
    }
    if let Some((id, status)) = message
        .strip_prefix("status[")
        .and_then(|s| s.split_once("]: "))
    {
        if status == "Connected" {
            let entry = sessions.entry(id.to_owned()).or_default();
            // A desktop receiver reconnects when switching to Window view. Its first
            // tile can start before the sender announces the new display mode.
            if entry.mode == Mode::Desktop {
                entry.mode = Mode::Connecting;
            }
        } else if let Some(receiver) = status.strip_prefix("Showing windows on ") {
            let entry = sessions.entry(id.to_owned()).or_default();
            entry.mode = if receiver.starts_with("iPhone (") {
                Mode::PhoneWindows
            } else {
                Mode::OtherWindows
            };
        } else if status.starts_with("Mirroring to ") || status.starts_with("Extending to ") {
            sessions.insert(
                id.to_owned(),
                Receiver {
                    mode: Mode::Desktop,
                    board_seen: false,
                },
            );
        }
    } else if let Some(id) = message
        .strip_prefix("device disconnected — session ")
        .and_then(|s| s.strip_suffix(" stopped"))
    {
        sessions.remove(id);
    } else if let Some((_, id)) = message
        .strip_prefix("deviceUI: activeSession removed ")
        .and_then(|s| s.split_once(" sessionID="))
    {
        sessions.remove(id);
    } else if *read == LogRead::Live && is_board_capture(message) {
        // Capture records carry the bundle but omit the receiver. A pending connection
        // can report its first capture before its device-specific Window status.
        let mut candidates = sessions.values_mut().filter(|r| r.mode != Mode::Desktop);
        if let Some(only) = candidates.next() {
            if candidates.next().is_none() && only.mode != Mode::OtherWindows {
                only.board_seen = true;
            }
        }
    }
}

fn is_board_capture(message: &str) -> bool {
    let Some(fields) = message.strip_prefix("workspace: tile=") else {
        return false;
    };
    let mut fields = fields.split_ascii_whitespace();
    fields.next().is_some()
        && fields.next() == Some("capture")
        && fields.next() == Some("start")
        && fields
            .next()
            .and_then(|f| f.strip_prefix("window="))
            .and_then(|n| n.parse::<u32>().ok())
            .is_some()
        && fields.next() == Some("app=com.drewritter.dealerboard.app")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const PHONE: &str = "status[wifi:iPhone]: Showing windows on iPhone (2852×2006)";
    const BOARD: &str = "workspace: tile=w1 capture start window=9784 app=com.drewritter.dealerboard.app size=2560x720 fps=120 attempt=0";
    const OTHER: &str = "workspace: tile=w1 capture start window=31927 app=com.apple.finder size=1504x832 fps=120 attempt=0";
    const END: &str = "deviceUI: activeSession removed peerID=example sessionID=wifi:iPhone";

    struct Log {
        dir: PathBuf,
    }

    impl Log {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "dealerboard-meow-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&dir).unwrap();
            Self { dir }
        }

        fn path(&self) -> PathBuf {
            self.dir.join("opendisplay.log")
        }

        fn append(&self, bytes: &[u8]) {
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.path())
                .unwrap()
                .write_all(bytes)
                .unwrap();
        }

        fn line(&self, message: &str) {
            self.append(format!("[21:00:49.475] {message}\n").as_bytes());
        }
    }

    impl Drop for Log {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.dir).unwrap();
        }
    }

    #[test]
    fn latches_only_after_this_phone_shows_the_board_and_rearms_after_disconnect() {
        let log = Log::new();
        let mut board = BoardSelection::arm(log.path(), Some(42));
        log.line("status[wifi:iPhone]: Connected");
        log.line(OTHER);
        log.line(BOARD);
        assert!(
            !board.poll(Some(42)),
            "the capture can precede the receiver's Window status"
        );
        log.line(PHONE);
        assert!(board.poll(Some(42)));
        log.line(OTHER);
        log.line("workspace: tile=w1 capture start display=3 size=3008x1692 fps=120 attempt=0");
        assert!(
            board.poll(Some(42)),
            "switching away keeps the layout for this session"
        );
        log.line("device disconnected — session wifi:iPhone stopped");
        assert!(!board.poll(Some(42)));
        log.line(PHONE);
        log.line(OTHER);
        assert!(
            !board.poll(Some(42)),
            "a reconnect requires a fresh board capture"
        );
        log.line(BOARD);
        assert!(board.poll(Some(42)));
        log.line(END);
        assert!(!board.poll(Some(42)));
    }

    #[test]
    fn captures_during_a_switch_from_a_desktop_mode_belong_to_the_new_window_session() {
        let log = Log::new();
        let mut board = BoardSelection::arm(log.path(), Some(42));
        for desktop in [
            "Mirroring to iPhone (3024×1964)",
            "Extending to iPhone (2670×1878)",
        ] {
            log.line(&format!("status[wifi:iPhone]: {desktop}"));
            log.line(BOARD);
            assert!(
                !board.poll(Some(42)),
                "desktop sharing alone cannot select the board"
            );
            log.line("status[wifi:iPhone]: Connected");
            log.line(BOARD);
            assert!(
                !board.poll(Some(42)),
                "wait for the phone's confirmed Window mode"
            );
            log.line(PHONE);
            assert!(
                board.poll(Some(42)),
                "the early capture counts when the switch completes"
            );
            log.line("status[wifi:iPhone]: Connected");
            assert!(
                board.poll(Some(42)),
                "a duplicate connection status keeps the selected board"
            );
        }
    }

    #[test]
    fn startup_recovers_session_context_but_never_replays_an_old_selection() {
        let log = Log::new();
        log.line(PHONE);
        log.line(BOARD);
        let mut board = BoardSelection::arm(log.path(), Some(42));
        assert!(!board.poll(Some(42)));
        log.line(BOARD);
        assert!(
            board.poll(Some(42)),
            "a new capture in an already connected session counts"
        );
        assert!(
            !board.poll(None),
            "a sender crash may leave no disconnect log"
        );
        log.line(BOARD);
        assert!(
            !board.poll(Some(43)),
            "an old sender's device context cannot survive a restart"
        );
    }

    #[test]
    fn replacing_the_sender_does_not_latch_unread_events_from_the_old_process() {
        let log = Log::new();
        let mut board = BoardSelection::arm(log.path(), Some(42));
        log.line(PHONE);
        log.line(BOARD);
        assert!(!board.poll(Some(43)));
        log.line("status[usb:123]: Connected");
        log.line("status[usb:123]: Showing windows on iPhone (2852×2006)");
        log.line(BOARD);
        assert!(board.poll(Some(43)));
        log.line("deviceUI: activeSession removed peerID=example sessionID=usb:123");
        assert!(!board.poll(Some(43)));

        log.line(PHONE);
        log.line(BOARD);
        log.line("encoder warm-up: status=0 ms=214");
        log.line("status[usb:123]: Connected");
        log.line(BOARD);
        log.line("status[usb:123]: Showing windows on iPhone (2852×2006)");
        assert!(
            board.poll(Some(44)),
            "a selection after the replacement launched is fresh"
        );
        log.line("device disconnected — session usb:123 stopped");
        assert!(
            !board.poll(Some(44)),
            "the previous process's phone must stay cleared"
        );
    }

    #[test]
    fn clears_receivers_when_two_sender_launches_land_between_polls() {
        let log = Log::new();
        let mut board = BoardSelection::arm(log.path(), Some(42));
        log.line(PHONE);
        log.line(BOARD);
        assert!(board.poll(Some(42)));

        // Two launches land before the next poll: the first marker clears the dead sender's
        // records, and the intermediate sender latches the board before the second replaces it.
        log.line("encoder warm-up: status=0 ms=214");
        log.line(PHONE);
        log.line(BOARD);
        log.line("encoder warm-up: status=0 ms=312");
        assert!(
            !board.poll(Some(44)),
            "a capture from the replaced sender cannot latch the surviving sender"
        );
    }

    #[test]
    fn ignores_other_receivers_similar_bundle_names_and_concurrent_ambiguous_captures() {
        let log = Log::new();
        let mut board = BoardSelection::arm(log.path(), Some(42));
        log.line("status[wifi:iPad]: Showing windows on iPad (2000×1500)");
        log.line(BOARD);
        log.line(PHONE);
        log.line(BOARD);
        assert!(
            !board.poll(Some(42)),
            "the tile log cannot identify which of two receivers owns it"
        );
        log.line("device disconnected — session wifi:iPad stopped");
        log.line(&BOARD.replace("dealerboard.app ", "dealerboard.app.helper "));
        log.line(&format!("other subsystem mentions {BOARD}"));
        assert!(!board.poll(Some(42)));
        log.line(BOARD);
        assert!(board.poll(Some(42)));
        log.line("device disconnected — session wifi:iPad stopped");
        assert!(
            board.poll(Some(42)),
            "another receiver's teardown cannot clear this phone"
        );
    }

    #[test]
    fn reads_whole_records_and_follows_rotated_and_truncated_files() {
        let log = Log::new();
        let mut board = BoardSelection::arm(log.path(), Some(42));
        log.line(PHONE);
        log.append(format!("[21:00:49.475] {BOARD}").as_bytes());
        assert!(
            !board.poll(Some(42)),
            "partial records wait for their newline"
        );
        log.append(b"\n");
        assert!(board.poll(Some(42)));
        log.line(END);
        fs::rename(log.path(), log.dir.join("opendisplay.log.1")).unwrap();
        log.line(PHONE);
        assert!(
            !board.poll(Some(42)),
            "drain the previous file before reading the new one"
        );
        log.line(BOARD);
        assert!(board.poll(Some(42)));
        fs::write(log.path(), b"").unwrap();
        log.line("status[usb:sample]: Showing windows on iPad (2000×1500)");
        log.line(BOARD);
        assert!(
            !board.poll(Some(42)),
            "a truncate and rewrite invalidates the earlier session"
        );
    }
}
