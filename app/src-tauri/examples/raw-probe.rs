// Diagnostic: raw pipe client that speaks the NDJSON envelope by hand.
// If this hangs where the TS client hangs, the host is at fault; if it
// answers, the TS transport is.
use std::io::{Read, Write};

fn main() {
    let endpoint = std::env::args()
        .nth(1)
        .expect("usage: raw-probe <endpoint>");
    let request = std::env::args()
        .nth(2)
        .unwrap_or_else(|| r#"{"type":"appInfo"}"#.to_string());

    let started = std::time::Instant::now();
    let mut pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&endpoint)
        .expect("open the pipe");
    println!("[{:?}] opened", started.elapsed());

    let line = format!("{{\"op\":\"call\",\"id\":1,\"request\":{request}}}\n");
    {
        let mut writer = &mut pipe;
        writer.write_all(line.as_bytes()).expect("write");
        writer.flush().expect("flush");
    }
    println!("[{:?}] wrote {}", started.elapsed(), line.trim());

    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = std::io::Read::read(&mut pipe, &mut chunk).expect("read");
        println!("[{:?}] read {n} bytes", started.elapsed());
        if n == 0 {
            println!("[{:?}] EOF", started.elapsed());
            break;
        }
        buffer.extend_from_slice(&chunk[..n]);
        if buffer.contains(&b'\n') {
            println!(
                "[{:?}] reply: {}",
                started.elapsed(),
                String::from_utf8_lossy(&buffer).trim()
            );
            break;
        }
        if started.elapsed() > std::time::Duration::from_secs(15) {
            println!("[{:?}] giving up after 15s", started.elapsed());
            break;
        }
    }
}
