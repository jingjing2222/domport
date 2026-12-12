//! A pull decoder consumes bounded network input. WouldBlock preserves every
//! codec's bit state across packets. EOF comes only from an explicit End.
use crate::contract::{Headers, PortError, PortResult};
use flate2::{Decompress, FlushDecompress, Status};
use std::{
    cell::RefCell,
    collections::VecDeque,
    io::{self, BufRead, BufReader, ErrorKind, Read},
    rc::Rc,
};

#[derive(Default)]
struct Input {
    bytes: VecDeque<u8>,
    ended: bool,
}
struct Source(Rc<RefCell<Input>>);
impl Read for Source {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        let mut state = self.0.borrow_mut();
        if state.bytes.is_empty() && !state.ended && !out.is_empty() {
            return Err(ErrorKind::WouldBlock.into());
        }
        state.bytes.read(out)
    }
}

type Layer = Box<dyn Read>;

/// A gzip member may contain another compressed layer. Cap each intermediate
/// stream as well as the final output, even when the parser remains blocked.
struct Limit {
    decoder: Layer,
    remaining: usize,
}
impl Read for Limit {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let limit = bytes.len().min(self.remaining.saturating_add(1));
        let n = self.decoder.read(&mut bytes[..limit])?;
        self.remaining = self
            .remaining
            .checked_sub(n)
            .ok_or(ErrorKind::FileTooLarge)?;
        Ok(n)
    }
}

fn check_end(reader: &mut impl Read) -> io::Result<usize> {
    if reader.read(&mut [0])? == 0 {
        Ok(0)
    } else {
        Err(ErrorKind::InvalidData.into())
    }
}

struct Brotli(brotli::Decompressor<Layer>);
impl Read for Brotli {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        let count = self.0.read(bytes)?;
        if count > 0 || bytes.is_empty() {
            return Ok(count);
        }
        // The second read reports trailing bytes already in the codec.
        if self.0.read(&mut [0])? != 0 {
            return Err(ErrorKind::InvalidData.into());
        }
        check_end(self.0.get_mut())
    }
}

/// Content-Encoding deflate uses a zlib wrapper. Demand StreamEnd so that a
/// truncated checksum cannot be mistaken for a clean transport EOF.
struct Zlib {
    input: BufReader<Layer>,
    decoder: Decompress,
    done: bool,
}
impl Read for Zlib {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        while !self.done {
            let input = self.input.fill_buf()?;
            let eof = input.is_empty();
            let flush = if eof {
                FlushDecompress::Finish
            } else {
                FlushDecompress::None
            };
            let (before, total) = (self.decoder.total_in(), self.decoder.total_out());
            let status = self
                .decoder
                .decompress(input, bytes, flush)
                .map_err(|_| ErrorKind::InvalidData)?;
            let consumed = (self.decoder.total_in() - before) as usize;
            let produced = (self.decoder.total_out() - total) as usize;
            self.input.consume(consumed);
            self.done = status == Status::StreamEnd;
            if produced > 0 {
                return Ok(produced);
            }
            if !self.done && consumed == 0 {
                return Err(if eof {
                    ErrorKind::UnexpectedEof
                } else {
                    ErrorKind::InvalidData
                }
                .into());
            }
        }
        check_end(&mut self.input)
    }
}

// miniz can consume the last compressed bytes of a sync flush and retain
// decoded bytes in its sliding window. A short downstream read must not
// make it ask the socket for another byte before returning that output.
// Always refill through the next dictionary boundary, including when an
// earlier packet ended partway into a window. Bound staging to one window.
const WINDOW: usize = 32 << 10;
type Member = flate2::bufread::GzDecoder<BufReader<Layer>>;
enum Codec {
    Gzip(Option<Member>),
    Deflate(Zlib),
}
struct Window {
    codec: Codec,
    offset: usize,
}
impl Window {
    fn buffered(codec: Codec) -> Layer {
        Box::new(BufReader::with_capacity(WINDOW, Self { codec, offset: 0 }))
    }
}
impl Read for Window {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        loop {
            let available = bytes.len().min(WINDOW - self.offset);
            let out = &mut bytes[..available];
            let n = match &mut self.codec {
                Codec::Deflate(reader) => reader.read(out)?,
                Codec::Gzip(slot) => {
                    let member = slot.as_mut().ok_or(ErrorKind::InvalidData)?;
                    let n = member.read(out)?;
                    if n == 0 && !member.get_mut().fill_buf()?.is_empty() {
                        // The previous member verified its CRC and length.
                        // Keep its unread compressed tail, reset the window.
                        let input = slot.take().ok_or(ErrorKind::InvalidData)?.into_inner();
                        *slot = Some(Member::new(input));
                        self.offset = 0;
                        continue;
                    }
                    n
                }
            };
            self.offset = (self.offset + n) % WINDOW;
            return Ok(n);
        }
    }
}

pub(super) struct Body {
    input: Rc<RefCell<Input>>,
    decoder: Layer,
    capacity: usize,
}
impl Body {
    pub fn new(headers: &Headers, capacity: usize, max_decoded: usize) -> PortResult<Self> {
        let input = Rc::new(RefCell::new(Input::default()));
        let mut decoder: Layer = Box::new(Source(input.clone()));
        let mut encodings = headers
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("content-encoding"))
            .flat_map(|(_, v)| v.split(','))
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("identity"))
            .take(5)
            .collect::<Vec<_>>();
        if encodings.len() > 4 {
            return Err(PortError::Quota);
        }
        while let Some(encoding) = encodings.pop() {
            decoder = match encoding.to_ascii_lowercase().as_str() {
                "gzip" | "x-gzip" => {
                    Window::buffered(Codec::Gzip(Some(Member::new(BufReader::new(decoder)))))
                }
                "br" => Box::new(Brotli(brotli::Decompressor::new(decoder, 8192))),
                "deflate" => Window::buffered(Codec::Deflate(Zlib {
                    input: BufReader::new(decoder),
                    decoder: Decompress::new(true),
                    done: false,
                })),
                _ => return Err(PortError::Unsupported),
            };
            decoder = Box::new(Limit {
                decoder,
                remaining: max_decoded,
            });
        }
        Ok(Self {
            input,
            decoder,
            capacity,
        })
    }
    pub fn offer(&self, bytes: &[u8]) -> PortResult<usize> {
        let mut input = self.input.borrow_mut();
        if input.ended {
            return Err(PortError::Closed);
        }
        let accepted = self
            .capacity
            .saturating_sub(input.bytes.len())
            .min(bytes.len());
        input
            .bytes
            .try_reserve(accepted)
            .map_err(|_| PortError::Quota)?;
        input.bytes.extend(&bytes[..accepted]);
        Ok(accepted)
    }
    pub fn queued(&self) -> usize {
        self.input.borrow().bytes.len()
    }
    pub fn ended(&self) -> bool {
        self.input.borrow().ended
    }
    pub fn finish(&self) -> PortResult<()> {
        if self.ended() {
            return Err(PortError::Closed);
        }
        self.input.borrow_mut().ended = true;
        Ok(())
    }
    pub fn drain(&mut self, bytes: &mut [u8]) -> PortResult<Option<usize>> {
        match self.decoder.read(bytes) {
            Ok(n) => Ok(Some(n)),
            Err(e) if e.kind() == ErrorKind::WouldBlock => Ok(None),
            Err(e) if e.kind() == ErrorKind::FileTooLarge => Err(PortError::Quota),
            Err(_) => Err(PortError::Io),
        }
    }
}

pub(super) fn charset(headers: &Headers) -> Option<&str> {
    // A quoted parameter may itself contain semicolons. Split at MIME
    // delimiters outside quoted strings and prefer the first charset.
    let (_, value) = headers
        .iter()
        .rev()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))?;
    let mut start = 0;
    let mut quoted = false;
    let mut escaped = false;
    for (at, c) in value
        .char_indices()
        .chain(std::iter::once((value.len(), ';')))
    {
        if escaped {
            escaped = false;
            continue;
        }
        match c {
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            ';' if !quoted => {
                if let Some((key, raw)) = value[start..at].split_once('=')
                    && key.trim().eq_ignore_ascii_case("charset")
                {
                    return Some(raw.trim().trim_matches('"'));
                }
                start = at + 1;
            }
            _ => {}
        }
    }
    None
}
