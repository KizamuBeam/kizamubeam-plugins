//! Template for a driver plugin in Rust (#616): the same made-up text protocol as templates/driver-typescript.
//! Replace the commands with your controller's. The app keeps the port, the stop (driver.stopSequence in
//! plugin.json), the work-area check and the laser lock; this code only turns commands and jobs into bytes and
//! reads the replies. A driver must import nothing, so it uses no host functions. Contract:
//! docs/driver-plugins.md in the main repository.
//!
//!   HELLO        → OK <name>             handshake on connect
//!   ?            → IDLE|RUN|HOLD <x> <y> status, position in mm
//!   J <dx> <dy> <feed>                    jog (relative, mm, mm/min)
//!   M <x> <y> <feed>                      move (absolute)
//!   H / P / R                             home, pause, resume
//!   L <x> <y> <power 0-1000> <feed>       one job line; the job ends with END
//!   STOP                                  stop (in plugin.json, sent by the app itself)
use kzb_plugin::driver::{from_hex, hex, Driver};
use kzb_plugin::export_driver;
use serde_json::{json, Value};

/// One instance per connection: keeps the settings from connect
#[derive(Default)]
pub struct TextDriver {
    flip_y: bool,
    bed_h: f64,
}

fn num(v: f64) -> String {
    let r = (v * 1000.0).round() / 1000.0;
    if r == 0.0 { "0".into() } else { format!("{r}") }
}

fn line(s: String) -> Value {
    json!({ "send": hex(format!("{s}\n").as_bytes()) })
}

fn f(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(Value::as_f64).unwrap_or(0.0)
}

impl TextDriver {
    fn settings(&mut self, device: &Value) {
        self.flip_y = device["settings"]["flipY"].as_bool().unwrap_or(false);
        self.bed_h = device["bedH"].as_f64().unwrap_or(300.0);
    }
    fn y(&self, v: f64) -> f64 {
        if self.flip_y { self.bed_h - v } else { v }
    }
}

impl Driver for TextDriver {
    fn encode_command(&mut self, c: &Value) -> Result<Value, String> {
        Ok(match c["cmd"].as_str().unwrap_or("") {
            "connect" => {
                self.settings(&c["device"]);
                json!({ "send": hex(b"HELLO\n"), "replyBytes": 64, "replyMs": 500 })
            }
            "status" => json!({ "send": hex(b"?\n"), "replyBytes": 64, "replyMs": 300 }),
            "jog" => {
                let dy = if self.flip_y { -f(c, "dy") } else { f(c, "dy") };
                line(format!("J {} {} {}", num(f(c, "dx")), num(dy), f(c, "feed").round()))
            }
            "move" => line(format!("M {} {} {}", num(f(c, "x")), num(self.y(f(c, "y"))), f(c, "feed").round())),
            "home" => line("H".into()),
            "pause" => line("P".into()),
            "resume" => line("R".into()),
            _ => Value::Null,
        })
    }

    fn decode(&mut self, r: &Value) -> Result<Value, String> {
        let bytes = from_hex(r["rx"].as_str().unwrap_or("")).unwrap_or_default();
        let s = String::from_utf8_lossy(&bytes).trim().to_string();
        Ok(match r["cmd"].as_str() {
            Some("connect") if s.starts_with("OK") => json!({ "ok": true, "message": s[2..].trim() }),
            Some("connect") => json!({ "ok": false, "message": "No answer to HELLO" }),
            Some("status") => {
                // A missing or garbled reply is not an error: report nothing and let the next poll try again
                let p: Vec<&str> = s.split_whitespace().collect();
                let state = match p.first() {
                    Some(&"RUN") => "Run",
                    Some(&"HOLD") => "Hold",
                    Some(&"IDLE") => "Idle",
                    _ => return Ok(Value::Null),
                };
                match (p.get(1).and_then(|v| v.parse::<f64>().ok()), p.get(2).and_then(|v| v.parse::<f64>().ok())) {
                    (Some(x), Some(y)) => json!({ "state": state, "pos": [x, self.y(y)] }),
                    _ => json!({ "state": state }),
                }
            }
            _ => Value::Null,
        })
    }

    fn encode_job(&mut self, job: &Value) -> Result<Value, String> {
        self.settings(&job["device"]);
        let m = &job["moves"];
        let col = |k: &str| m[k].as_array().cloned().unwrap_or_default();
        let (x, y, s, fd) = (col("x"), col("y"), col("s"), col("f"));
        let mut out = String::new();
        for i in 0..x.len() {
            let g = |a: &Vec<Value>| a.get(i).and_then(Value::as_f64).unwrap_or(0.0);
            out += &format!("L {} {} {} {}\n", num(g(&x)), num(self.y(g(&y))), (g(&s) * 1000.0).round(), g(&fd).round());
        }
        out += "END\n";
        Ok(json!({ "data": hex(out.as_bytes()) }))
    }
}

export_driver!(TextDriver);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_commands_and_reads_status() {
        let mut d = TextDriver::default();
        let c = d.encode_command(&json!({ "cmd": "connect", "device": { "bedH": 300, "settings": { "flipY": true } } })).unwrap();
        assert_eq!(c["send"], hex(b"HELLO\n"));
        assert_eq!(d.encode_command(&json!({ "cmd": "move", "x": 10, "y": 50, "feed": 3000 })).unwrap()["send"], hex(b"M 10 250 3000\n"));
        let st = d.decode(&json!({ "cmd": "status", "rx": hex(b"RUN 10 250\n") })).unwrap();
        assert_eq!(st, json!({ "state": "Run", "pos": [10.0, 50.0] }));
        assert_eq!(d.decode(&json!({ "cmd": "status", "rx": "" })).unwrap(), Value::Null);
        assert_eq!(d.encode_command(&json!({ "cmd": "fly" })).unwrap(), Value::Null);
    }
}
