//! CSS selectors, CSSOM and incremental style over the live DOM.
mod conditions;
mod declaration;
mod families;
pub use families::{FontFamily, font_families};
mod selector;
mod sheet;
mod variables;
pub use conditions::{MediaOptions, supports};
use cssparser::{Parser, Token};
pub use declaration::{Declaration, DeclarationBlock};
pub use selector::Selector;
pub use sheet::{CssRule, Origin, StyleSheet};

fn bounded_tokens(text: &str) -> bool {
    fn check(p: &mut Parser<'_>, depth: u8) -> Result<(), cssparser::ParseError<()>> {
        if depth > 48 {
            return Err(cssparser::ParseError::unexpected_token());
        }
        while let Ok(token) = p.next() {
            if token.is_parse_error() {
                return Err(cssparser::ParseError::unexpected_token());
            }
            if matches!(
                token,
                Token::Function(_)
                    | Token::ParenthesisBlock
                    | Token::SquareBracketBlock
                    | Token::CurlyBracketBlock
            ) {
                p.parse_nested_block(|nested| check(nested, depth + 1))?;
            }
        }
        Ok(())
    }
    check(&mut Parser::new(text), 0).is_ok()
}
mod length;
pub use length::used_length;
/// Resolve a source-size length using the initial font metrics. Unlike
/// property values, percentages have no containing block in a sizes list.
pub fn media_length(text: &str, viewport: crate::contract::Viewport) -> Option<f32> {
    length::Units {
        viewport,
        font: 16.,
        root: 16.,
        basis: None,
    }
    .pixels(text)
}
mod cascade;
mod property;
pub use cascade::ComputedStyle;
mod engine;
mod rules;
pub use engine::{SheetId, StyleEngine, StyleStats};
#[cfg(test)]
#[path = "../../../../tests/css/cascade.rs"]
mod fixtures;
#[cfg(test)]
#[path = "../../../../tests/css/incremental.rs"]
mod incremental;
