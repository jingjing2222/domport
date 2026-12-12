JSON.stringify({
  path: location.pathname + location.search + location.hash,
  length: history.length,
  grantVisible: typeof __dp_domport_haptics_v1_m1 === 'function',
  sessionVisible: document.cookie.includes('session='),
  marker: document.getElementById('marker')?.getAttribute('data-resolved') ?? null,
  content: document.getElementById('title')?.textContent ?? null
})
