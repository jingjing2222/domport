(function ($, settings) {
  'use strict'
  walkLog.push('footer')
  $('#rest').on('click', async function () {
    const response = await fetch(settings.rest, { headers: { 'X-WP-Nonce': settings.restNonce } })
    const data = await response.json()
    if (!response.ok || data.result === 'subscriber') $('#rest-result').showNotes(response.status)
  })
  $('#ajax').on('click', function () {
    $.ajax({
      type: 'POST', url: settings.ajax,
      data: { action: 'read_notes', confirmation: settings.ajaxNonce },
      complete(response) {
        if (response.status === 403 || response.responseJSON?.data.result === 'subscriber') {
          $('#ajax-result').showNotes(response.status)
        }
      }
    })
  })
})(window.jQuery, window.walkSettings)
