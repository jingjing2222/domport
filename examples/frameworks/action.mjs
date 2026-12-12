export async function send(count) {
  const response = await fetch('./action', {method:'POST', body:String(count)})
  if (!response.ok) throw Error('Request failed')
  return response.text()
}
