//! Driver plugins (#616): a driver translates the app's commands and jobs into a controller's bytes. It runs in
//! the machine link of the app (wasmi), not in the editor, and must import nothing: no host functions. The app
//! keeps the port, the stop, the work-area check and the laser lock. Contract: `docs/driver-plugins.md` in the
//! main repository. Bytes are lower-case hex strings ([`hex`], [`from_hex`]).
//!
//! ```ignore
//! use kzb_plugin::{driver::{hex, Driver}, export_driver};
//! use serde_json::{json, Value};
//! #[derive(Default)]
//! struct Mine;
//! impl Driver for Mine {
//!     fn encode_command(&mut self, cmd: &Value) -> Result<Value, String> {
//!         Ok(match cmd["cmd"].as_str() {
//!             Some("home") => json!({ "send": hex(b"H\n") }),
//!             _ => Value::Null,
//!         })
//!     }
//! }
//! export_driver!(Mine);
//! ```
use serde_json::Value;

/// A driver: one instance per connection, so it may keep state (e.g. the settings from `connect`)
pub trait Driver: Default {
    /// `{ cmd: "connect" | "status" | "jog" | "move" | "home" | "pause" | "resume", … }` →
    /// `{ send, replyBytes?, replyMs? }`, `{ steps: [...] }` (connect may add `session`), or `null`
    fn encode_command(&mut self, cmd: &Value) -> Result<Value, String>;
    /// `{ cmd, rx, rxs }` → `{ state?, pos?, message?, ok? }` or `null`
    fn decode(&mut self, _reply: &Value) -> Result<Value, String> {
        Ok(Value::Null)
    }
    /// The job input → `{ data: "hex" }` or `{ packets: ["hex", …] }`
    fn encode_job(&mut self, _job: &Value) -> Result<Value, String> {
        Err("plugin-no-function".into())
    }
}

/// Calls the driver function the app named
pub fn dispatch<D: Driver>(d: &mut D, name: &str, input: Value) -> Result<Value, String> {
    match name {
        "encodeCommand" => d.encode_command(&input),
        "decode" => d.decode(&input),
        "encodeJob" => d.encode_job(&input),
        _ => Err("plugin-no-function".into()),
    }
}

/// Bytes as lower-case hex
pub fn hex(b: &[u8]) -> String {
    const D: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for &x in b {
        s.push(D[(x >> 4) as usize] as char);
        s.push(D[(x & 15) as usize] as char);
    }
    s
}

/// Hex (as the app sends replies) as bytes; `None` when it isn't hex
pub fn from_hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

/// Export the WebAssembly functions the app calls (`kzb_api`, `kzb_alloc`, `kzb_call`) for a [`Driver`]
#[macro_export]
macro_rules! export_driver {
    ($driver:ty) => {
        ::std::thread_local! {
            static KZB_DRIVER: ::std::cell::RefCell<$driver> = ::std::cell::RefCell::new(<$driver as ::std::default::Default>::default());
        }
        #[no_mangle]
        pub extern "C" fn kzb_api() -> i32 {
            $crate::API
        }
        #[no_mangle]
        pub extern "C" fn kzb_alloc(len: u32) -> u32 {
            $crate::abi::alloc(len)
        }
        #[no_mangle]
        pub extern "C" fn kzb_call(fn_ptr: u32, fn_len: u32, in_ptr: u32, in_len: u32) -> u64 {
            $crate::abi::call(fn_ptr, fn_len, in_ptr, in_len, |name, input| KZB_DRIVER.with(|d| $crate::driver::dispatch(&mut *d.borrow_mut(), name, input)))
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Default)]
    struct Counter(u32);
    impl Driver for Counter {
        fn encode_command(&mut self, _cmd: &Value) -> Result<Value, String> {
            self.0 += 1;
            Ok(json!({ "send": hex(&[self.0 as u8]) }))
        }
    }

    #[test]
    fn dispatch_keeps_state_and_names_missing_functions() {
        let mut d = Counter::default();
        assert_eq!(dispatch(&mut d, "encodeCommand", json!({})).unwrap()["send"], "01");
        assert_eq!(dispatch(&mut d, "encodeCommand", json!({})).unwrap()["send"], "02");
        assert_eq!(dispatch(&mut d, "decode", json!({})).unwrap(), Value::Null);
        assert_eq!(dispatch(&mut d, "encodeJob", json!({})), Err("plugin-no-function".into()));
        assert_eq!(dispatch(&mut d, "fly", json!({})), Err("plugin-no-function".into()));
    }

    #[test]
    fn hex_round_trip() {
        assert_eq!(hex(&[0, 0xab, 0x10]), "00ab10");
        assert_eq!(from_hex("00ab10"), Some(vec![0, 0xab, 0x10]));
        assert_eq!(from_hex("0"), None);
        assert_eq!(from_hex("zz"), None);
    }
}
