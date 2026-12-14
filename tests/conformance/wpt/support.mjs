// These are support files from the same verified Git tree as the tests.
// They add no cases to the frozen inventory and are never rewritten.
const scripts = 'html/semantics/scripting-1/the-script-element/'
export const wptSupport = [
  'common/dummy.xml', 'common/dummy.xhtml',
  'fonts/Ahem.ttf', 'fonts/Ahem.ttf.headers', 'fonts/ahem.css', 'fonts/ahem.css.headers',
  'dom/nodes/Document-createElementNS.js', 'dom/nodes/creators.js',
  'dom/nodes/mutationobservers.js', 'dom/nodes/pre-insertion-validation-hierarchy.js',
  'dom/nodes/pre-insertion-validation-notfound.js',
  ...['module/', 'defer.js', 'resources/dynamically-created-defer-script.js',
    'script-not-found-not-executed.py', 'script-not-found-not-executed-2.py',
    'support/'].map(path => scripts + path),
  'html/syntax/parsing/support/DOMContentLoaded-defer.js',
  'html/syntax/parsing/resources/adoption-agency-reparenting.js',
  'html/syntax/parsing/resources/chunked-response.py',
  'html/webappapis/dynamic-markup-insertion/document-write/007.js',
  'html/webappapis/dynamic-markup-insertion/document-write/008.js',
  'html/webappapis/dynamic-markup-insertion/document-write/008-1.js',
  'html/webappapis/scripting/event-loops/resources/common.js',
  'tools/wptserve/wptserve/', 'tools/wptserve/setup.py',
  'tools/localpaths.py', 'tools/serve/', 'tools/manifest/', 'tools/metadata/', 'tools/gitignore/',
  ...['pywebsocket3/pywebsocket3/', 'atomicwrites/atomicwrites/', 'html5lib/html5lib/',
    'six/six.py', 'webencodings/webencodings/', 'h2/src/', 'hpack/src/', 'hyperframe/src/']
    .map(path => 'tools/third_party/' + path),
]
