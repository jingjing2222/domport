// The same probes run in both reference browsers and in the embedded VM.
// Offsets intentionally fall on grapheme boundaries. The separate native
// tests cover W03 snapping for edits inside a joined emoji.
function rangeValues(el, area) {
  const cases = [
    [el, 2, 5, '가\r\n나', 'end'],
    [area, 2, 5, '가\r\n나', 'select'],
    [el, 2, 5, '\n', 'end'],
    [el, 2, 7, '가\r\n나', 'end'],
    [el, 3, 3, '😀', 'preserve'],
    [area, 1, 4, '가', 'preserve'],
    [el, 2, 2, '가나', 'preserve'],
    [area, 0, 1, '가나', 'preserve'],
    [el, 1, 2, '가', 'preserve'],
    [el, 3, 6, '가', 'start'],
    [area, 40, 60, '가', 'select'],
    [area, 2, 2, '😀\r\n가', 'preserve'],
    [el, 1, 6, '나', 'preserve']
  ]
  return cases.map(([field, first, last, text, mode]) => {
    field.value = 'abcdefg'
    field.setSelectionRange(2, 5, 'backward')
    field.setRangeText(text, first, last, mode)
    return [field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]
  })
}

function rangeDirections(field, direction) {
  field.value = 'abcdefg'
  const out = []
  const record = () => out.push(field.selectionDirection)
  field.setSelectionRange(2, 5, direction)
  record()
  field.value = field.value
  record()
  field.selectionStart = 3
  record()
  field.selectionEnd = 6
  record()
  field.selectionStart = 6
  record()
  field.setSelectionRange(3, 3, direction)
  record()
  field.setSelectionRange(1, 6, direction)
  field.selectionEnd = 0
  record()
  field.setSelectionRange(2, 5, direction)
  field.setRangeText('가')
  record()
  field.setSelectionRange(2, 5, direction)
  field.setRangeText('나', 1, 2, 'select')
  record()
  field.setSelectionRange(1, 3, direction)
  field.select()
  record()
  for (const value of ['backward', 'forward', 'none']) {
    field.selectionDirection = value
    record()
  }
  field.setSelectionRange(0, 2, 'backward')
  field.value = 'xyz'
  record()
  return out.join('/')
}

function rangeAssignments(el, area) {
  return [[el, 'abcd', 'ab\r\ncd'], [area, 'a\nbc', 'a\r\nbc']].flatMap(([field, value, equivalent]) => {
    field.value = value
    field.setSelectionRange(1, 3, 'backward')
    const read = () => [field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]
    field.value = equivalent
    const same = read()
    field.value = 'wxyz'
    return [same, read()]
  })
}
