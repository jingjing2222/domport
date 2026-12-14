(function ($) {
  'use strict'
  walkLog.push('header:' + $.fn.jquery)
  $.fn.showNotes = function (status) {
    return this.text(status === 200 ? 'Subscriber notes' : 'Sign in required')
  }
})(window.jQuery)
