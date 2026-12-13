//! Deterministic control of real loopback HTTP response order. Calls occur
//! on the test owner thread. The production HTTP workers connect independently.
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, ErrorKind, Write},
    net::{TcpListener, TcpStream},
    time::{Duration, Instant},
};

pub struct Server {
    listener: TcpListener,
    pub origin: String,
    pub requests: Vec<(String, String)>,
    pub sent: Vec<String>,
    pub expected_posts: HashMap<String, Vec<u8>>,
    held: HashMap<String, TcpStream>,
}
impl Server {
    pub fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        Self {
            listener,
            origin,
            requests: vec![],
            sent: vec![],
            expected_posts: HashMap::new(),
            held: Default::default(),
        }
    }
    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.origin)
    }
    pub fn accept(&mut self) {
        loop {
            let stream = match self.listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == ErrorKind::WouldBlock => break,
                Err(e) => panic!("HTTP accept {e}"),
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut input = BufReader::new(&stream);
            let mut line = String::new();
            input.read_line(&mut line).unwrap();
            let method = line.split_ascii_whitespace().next().unwrap().to_owned();
            let path = line.split_ascii_whitespace().nth(1).unwrap().to_owned();
            let mut headers = String::new();
            loop {
                line.clear();
                assert!(input.read_line(&mut line).unwrap() > 0 && headers.len() < 65536);
                if line == "\r\n" {
                    break;
                }
                headers.push_str(&line);
            }
            if let Some(expected) = self.expected_posts.remove(&path) {
                use std::io::Read;
                assert_eq!(method, "POST");
                let fields = headers.to_ascii_lowercase();
                assert!(
                    fields
                        .lines()
                        .any(|h| h == "content-type: application/x-www-form-urlencoded")
                );
                let length = format!("content-length: {}", expected.len());
                assert!(fields.lines().any(|h| h == length));
                let mut bytes = vec![0; expected.len()];
                input.read_exact(&mut bytes).unwrap();
                assert_eq!(bytes, expected);
            } else {
                assert_eq!(method, "GET", "unexpected request to {path}");
            }
            self.requests.push((path.clone(), headers));
            assert!(
                self.held.insert(path.clone(), stream).is_none(),
                "duplicate pending {path}"
            );
        }
    }
    pub fn requested(&self, path: &str) -> bool {
        self.held.contains_key(path)
    }
    /// Deliver the headers and a prefix but retain the socket. Closing
    /// the socket would signal EOF and release the document parser.
    pub fn open_html(&mut self, path: &str, bytes: &[u8]) {
        let stream = self.held.get_mut(path).unwrap();
        stream.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/html; charset=utf-8\r\n\r\n").unwrap();
        stream.write_all(bytes).unwrap();
        stream.flush().unwrap();
    }
    pub fn send(&mut self, path: &str, status: u16, headers: &str, body: &[u8]) {
        let mut stream = self
            .held
            .remove(path)
            .unwrap_or_else(|| panic!("missing {path}, {:?}", self.requests));
        write!(
            stream,
            "HTTP/1.1 {status} Result\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n",
            body.len()
        )
        .unwrap();
        stream.write_all(body).unwrap();
        self.sent.push(path.into());
    }
    pub fn until<E>(&mut self, mut step: impl FnMut(&Self) -> Result<bool, E>) -> Result<(), E> {
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            self.accept();
            if step(self)? {
                return Ok(());
            }
            assert!(
                Instant::now() < deadline,
                "HTTP timeout {:?} sent {:?}",
                self.requests,
                self.sent
            );
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}
