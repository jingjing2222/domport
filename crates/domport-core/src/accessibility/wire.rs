use super::*;

pub(super) fn encode(
    id: DocumentId,
    revision: Revision,
    sequence: u64,
    rows: &[Entry],
) -> PortResult<Vec<u8>> {
    fn frame(bytes: &mut Vec<u8>, frame: Frame) -> PortResult<()> {
        for field in [frame.x, frame.y, frame.width, frame.height] {
            if !field.is_finite() {
                return Err(PortError::Invalid);
            }
            bytes.extend(field.to_le_bytes());
        }
        Ok(())
    }
    let mut bytes = b"DPA1".to_vec();
    bytes.extend((rows.len() as u32).to_le_bytes());
    for field in [id.surface, id.generation, revision, sequence] {
        bytes.extend(field.to_le_bytes());
    }
    for entry in rows {
        bytes.extend(entry.node.to_le_bytes());
        bytes.extend(entry.view.unwrap_or_default().to_le_bytes());
        for field in [
            entry.role as u32,
            entry.flags,
            entry.actions,
            entry.fragments.len() as u32,
        ] {
            bytes.extend(field.to_le_bytes());
        }
        frame(&mut bytes, entry.frame)?;
        let strings = [&entry.name, &entry.value, &entry.hint];
        for text in strings {
            bytes.extend((text.len() as u32).to_le_bytes());
        }
        for text in strings {
            bytes.extend(text.as_bytes());
        }
        for fragment in &entry.fragments {
            frame(&mut bytes, *fragment)?;
        }
        if bytes.len() > 16 << 20 {
            return Err(PortError::Quota);
        }
    }
    Ok(bytes)
}
