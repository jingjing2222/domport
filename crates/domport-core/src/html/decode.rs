//! Select an encoding once, before exposing DOM or running a script. Only the
//! initial sniff window can be retained. Subsequent calls keep decoder state.
use crate::contract::{PortError, PortResult};
use encoding_rs::{
    CoderResult, Decoder, Encoding, UTF_8, UTF_16BE, UTF_16LE, WINDOWS_1252, X_USER_DEFINED,
};
use html5ever::tokenizer::{
    BufferQueue, StartTag, Tag, Token, TokenSink, TokenSinkResult, Tokenizer, states::RawKind,
};
use std::cell::Cell;

const WINDOW: usize = 1024;

pub(super) struct Decode {
    transport: Option<&'static Encoding>,
    prefix: Vec<u8>,
    decoder: Option<Decoder>,
    pub errors: bool,
}

impl Decode {
    pub fn new(charset: Option<&str>) -> Self {
        Self {
            transport: charset.and_then(|s| Encoding::for_label(s.as_bytes())),
            prefix: vec![],
            decoder: None,
            errors: false,
        }
    }

    pub fn encoding(&self) -> Option<&'static str> {
        self.decoder.as_ref().map(|d| d.encoding().name())
    }

    pub fn feed(&mut self, input: &[u8], eof: bool) -> PortResult<String> {
        let mut output = String::new();
        let mut rest = input;
        if self.decoder.is_none() {
            let count = rest.len().min(WINDOW - self.prefix.len());
            self.prefix.extend_from_slice(&rest[..count]);
            rest = &rest[count..];
            let Some((encoding, skip)) = self.choose(eof) else {
                return Ok(output);
            };
            self.decoder = Some(encoding.new_decoder_without_bom_handling());
            let prefix = std::mem::take(&mut self.prefix);
            self.decode(&prefix[skip..], false, &mut output)?;
        }
        self.decode(rest, eof, &mut output)?;
        Ok(output)
    }

    fn decode(&mut self, bytes: &[u8], eof: bool, output: &mut String) -> PortResult<()> {
        let decoder = self.decoder.as_mut().ok_or(PortError::Invalid)?;
        let capacity = decoder
            .max_utf8_buffer_length(bytes.len())
            .ok_or(PortError::Quota)?;
        output.try_reserve(capacity).map_err(|_| PortError::Quota)?;
        let (result, read, errors) = decoder.decode_to_string(bytes, output, eof);
        self.errors |= errors;
        if result != CoderResult::InputEmpty || read != bytes.len() {
            return Err(PortError::Quota);
        }
        Ok(())
    }

    fn choose(&self, eof: bool) -> Option<(&'static Encoding, usize)> {
        let prefix = self.prefix.as_slice();
        if let Some(found) = Encoding::for_bom(prefix) {
            return Some(found);
        }
        if !eof
            && [b"\xef\xbb\xbf".as_slice(), b"\xff\xfe", b"\xfe\xff"]
                .iter()
                .any(|bom| bom.starts_with(prefix))
        {
            return None;
        }
        if let Some(header) = self.transport {
            return Some((header, 0));
        }
        // A tokenizer-only prescan handles split tags, quoted attributes,
        // comments and raw text, without constructing a speculative document.
        let scanner = Tokenizer::new(Sniff::default(), Default::default());
        let queue = BufferQueue::default();
        queue.push_back(String::from_utf8_lossy(prefix).as_ref().into());
        let _ = scanner.feed(&queue);
        scanner
            .sink
            .chosen
            .get()
            .or_else(|| (eof || prefix.len() == WINDOW).then_some(UTF_8))
            .map(|encoding| (encoding, 0))
    }
}

#[derive(Default)]
struct Sniff {
    chosen: Cell<Option<&'static Encoding>>,
    in_text: Cell<bool>,
}

impl TokenSink for Sniff {
    type Handle = ();

    fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
        if self.chosen.get().is_some() {
            return TokenSinkResult::Continue;
        }
        match token {
            Token::TagToken(tag) if tag.kind == StartTag => match &*tag.name {
                "meta" => self.chosen.set(meta_encoding(&tag)),
                "html" | "head" | "link" | "base" | "basefont" | "bgsound" => (),
                "style" | "title" => {
                    self.in_text.set(true);
                    return TokenSinkResult::RawData(if &*tag.name == "title" {
                        RawKind::Rcdata
                    } else {
                        RawKind::Rawtext
                    });
                }
                // Commit before a parser script or ordinary body, even if
                // the server is waiting for an early request before EOF.
                _ => self.chosen.set(Some(UTF_8)),
            },
            Token::TagToken(tag) => {
                self.in_text.set(false);
                if &*tag.name == "head" {
                    self.chosen.set(Some(UTF_8));
                }
            }
            Token::CharacterTokens(text) if !self.in_text.get() && !text.trim().is_empty() => {
                self.chosen.set(Some(UTF_8))
            }
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

fn meta_encoding(tag: &Tag) -> Option<&'static Encoding> {
    let attr = |key: &str| {
        tag.attrs
            .iter()
            .find(|a| &*a.name.local == key)
            .map(|a| a.value.as_ref())
    };
    let label = if let Some(label) = attr("charset") {
        label
    } else {
        if !attr("http-equiv")?.eq_ignore_ascii_case("content-type") {
            return None;
        }
        attr("content")?.split(';').find_map(|part| {
            let (name, value) = part.split_once('=')?;
            name.trim()
                .eq_ignore_ascii_case("charset")
                .then(|| value.trim().trim_matches(['\'', '"']))
        })?
    };
    let encoding = Encoding::for_label(label.as_bytes())?;
    Some(if encoding == UTF_16LE || encoding == UTF_16BE {
        UTF_8
    } else if encoding == X_USER_DEFINED {
        WINDOWS_1252
    } else {
        encoding
    })
}
