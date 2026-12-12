// Domport's implemented Web IDL surface. Behavior lives in the document VM.
// Use ordinary Web IDL types here, independently of native extension specs.
callback VoidFunction = undefined ();
callback FrameRequestCallback = undefined (double time);
callback MutationCallback = undefined (sequence<MutationRecord> records, MutationObserver observer);
dictionary EventListenerOptions { boolean capture = false; };
dictionary AddEventListenerOptions : EventListenerOptions {
  boolean once = false;
  boolean passive;
  AbortSignal signal;
};
dictionary EventInit {
  boolean bubbles = false;
  boolean cancelable = false;
  boolean composed = false;
};
dictionary CustomEventInit : EventInit { any detail = null; };
dictionary MouseEventInit : EventInit {
  long clientX = 0;
  long clientY = 0;
  short button = 0;
  unsigned short buttons = 0;
  long detail = 0;
  boolean ctrlKey = false;
  boolean altKey = false;
  boolean shiftKey = false;
  boolean metaKey = false;
};
dictionary MutationObserverInit {
  boolean childList = false;
  boolean attributes;
  boolean characterData;
  boolean subtree = false;
  boolean attributeOldValue;
  boolean characterDataOldValue;
  sequence<DOMString> attributeFilter;
};
dictionary ScrollToOptions {
  unrestricted double left;
  unrestricted double top;
  DOMString behavior = "auto";
};
dictionary WorkerOptions {
  DOMString name = "";
  WorkerType type = "classic";
};
enum WorkerType { "classic", "module" };

[Exposed=Window] interface EventTarget {
  constructor();
  undefined addEventListener(DOMString type, object? callback, optional (AddEventListenerOptions or boolean) options = {});
  undefined removeEventListener(DOMString type, object? callback, optional (EventListenerOptions or boolean) options = {});
  boolean dispatchEvent(Event event);
};
[Exposed=Window] interface Event {
  constructor(DOMString type, optional EventInit eventInitDict = {});
  readonly attribute DOMString type;
  readonly attribute EventTarget? target;
  readonly attribute EventTarget? currentTarget;
  readonly attribute unsigned short eventPhase;
  readonly attribute boolean bubbles;
  readonly attribute boolean cancelable;
  readonly attribute boolean composed;
  readonly attribute boolean defaultPrevented;
  readonly attribute double timeStamp;
  attribute boolean cancelBubble;
  attribute boolean returnValue;
  undefined preventDefault();
  undefined stopPropagation();
  undefined stopImmediatePropagation();
  sequence<EventTarget> composedPath();
  undefined initEvent(DOMString type, optional boolean bubbles = false, optional boolean cancelable = false);
};
[Exposed=Window] interface CustomEvent : Event {
  constructor(DOMString type, optional CustomEventInit eventInitDict = {});
  readonly attribute any detail;
};
[Exposed=Window] interface MouseEvent : Event {
  constructor(DOMString type, optional MouseEventInit eventInitDict = {});
  readonly attribute long clientX;
  readonly attribute long clientY;
  readonly attribute short button;
  readonly attribute unsigned short buttons;
};
[Exposed=Window] interface AbortSignal : EventTarget {
  readonly attribute boolean aborted;
  readonly attribute any reason;
  undefined throwIfAborted();
};
[Exposed=Window] interface AbortController {
  constructor();
  [SameObject] readonly attribute AbortSignal signal;
  undefined abort(optional any reason);
};
[Exposed=Window] interface Node : EventTarget {
  readonly attribute unsigned short nodeType;
  readonly attribute DOMString nodeName;
  readonly attribute Document? ownerDocument;
  readonly attribute Node? parentNode;
  readonly attribute Element? parentElement;
  [SameObject] readonly attribute NodeList childNodes;
  readonly attribute Node? firstChild;
  readonly attribute Node? lastChild;
  readonly attribute Node? previousSibling;
  readonly attribute Node? nextSibling;
  readonly attribute boolean isConnected;
  attribute DOMString? nodeValue;
  attribute DOMString? textContent;
  boolean hasChildNodes();
  boolean contains(Node? other);
  boolean isSameNode(Node? otherNode);
  boolean isEqualNode(Node? otherNode);
  Node getRootNode();
  Node cloneNode(optional boolean subtree = false);
  unsigned short compareDocumentPosition(Node other);
  Node insertBefore(Node node, Node? child);
  Node appendChild(Node node);
  Node replaceChild(Node node, Node child);
  Node removeChild(Node child);
  undefined normalize();
};
interface mixin ParentNode {
  [SameObject] readonly attribute HTMLCollection children;
  readonly attribute Element? firstElementChild;
  readonly attribute Element? lastElementChild;
  readonly attribute unsigned long childElementCount;
  undefined prepend((Node or DOMString)... nodes);
  undefined append((Node or DOMString)... nodes);
  undefined replaceChildren((Node or DOMString)... nodes);
  Element? querySelector(DOMString selectors);
  NodeList querySelectorAll(DOMString selectors);
};
interface mixin ChildNode {
  undefined before((Node or DOMString)... nodes);
  undefined after((Node or DOMString)... nodes);
  undefined replaceWith((Node or DOMString)... nodes);
  undefined remove();
};
[Exposed=Window] interface CharacterData : Node {
  [LegacyNullToEmptyString] attribute DOMString data;
  readonly attribute unsigned long length;
  DOMString substringData(unsigned long offset, unsigned long count);
  undefined appendData(DOMString data);
  undefined deleteData(unsigned long offset, unsigned long count);
  undefined insertData(unsigned long offset, DOMString data);
  undefined replaceData(unsigned long offset, unsigned long count, DOMString data);
};
CharacterData includes ChildNode;
[Exposed=Window] interface Text : CharacterData {
  constructor(optional DOMString data = "");
  Text splitText(unsigned long offset);
  readonly attribute DOMString wholeText;
};
[Exposed=Window] interface Comment : CharacterData {
  constructor(optional DOMString data = "");
};
[Exposed=Window] interface NodeList {
  readonly attribute unsigned long length;
  Node? item(unsigned long index);
};
[Exposed=Window] interface HTMLCollection {
  readonly attribute unsigned long length;
  Element? item(unsigned long index);
  Element? namedItem(DOMString name);
};
[Exposed=Window] interface DOMTokenList {
  readonly attribute unsigned long length;
  DOMString? item(unsigned long index);
  boolean contains(DOMString token);
  undefined add(DOMString... tokens);
  undefined remove(DOMString... tokens);
  boolean toggle(DOMString token, optional boolean force);
  boolean replace(DOMString token, DOMString newToken);
  attribute DOMString value;
};
[Exposed=Window] interface Attr : Node {
  readonly attribute DOMString? namespaceURI;
  readonly attribute DOMString? prefix;
  readonly attribute DOMString localName;
  readonly attribute DOMString name;
  attribute DOMString value;
  readonly attribute Element? ownerElement;
  readonly attribute boolean specified;
};
[Exposed=Window] interface NamedNodeMap {
  readonly attribute unsigned long length;
  Attr? item(unsigned long index);
  Attr? getNamedItem(DOMString qualifiedName);
  Attr? getNamedItemNS(DOMString? namespace, DOMString localName);
  Attr? setNamedItem(Attr attr);
  Attr? setNamedItemNS(Attr attr);
  Attr removeNamedItem(DOMString qualifiedName);
  Attr removeNamedItemNS(DOMString? namespace, DOMString localName);
};
[Exposed=Window] interface Element : Node {
  [SameObject] readonly attribute NamedNodeMap attributes;
  Attr? getAttributeNode(DOMString qualifiedName);
  Attr? getAttributeNodeNS(DOMString? namespace, DOMString localName);
  Attr? setAttributeNode(Attr attr);
  Attr? setAttributeNodeNS(Attr attr);
  Attr removeAttributeNode(Attr attr);
  readonly attribute DOMString? namespaceURI;
  readonly attribute DOMString? prefix;
  readonly attribute DOMString localName;
  readonly attribute DOMString tagName;
  attribute DOMString id;
  attribute DOMString className;
  [SameObject, PutForwards=value] readonly attribute DOMTokenList classList;
  [LegacyNullToEmptyString] attribute DOMString innerHTML;
  [LegacyNullToEmptyString] attribute DOMString outerHTML;
  DOMString? getAttribute(DOMString qualifiedName);
  DOMString? getAttributeNS(DOMString? namespace, DOMString localName);
  sequence<DOMString> getAttributeNames();
  boolean hasAttribute(DOMString qualifiedName);
  boolean hasAttributes();
  undefined setAttribute(DOMString qualifiedName, DOMString value);
  undefined setAttributeNS(DOMString? namespace, DOMString qualifiedName, DOMString value);
  undefined removeAttribute(DOMString qualifiedName);
  undefined removeAttributeNS(DOMString? namespace, DOMString localName);
  boolean toggleAttribute(DOMString qualifiedName, optional boolean force);
  boolean matches(DOMString selectors);
  Element? closest(DOMString selectors);
  HTMLCollection getElementsByTagName(DOMString qualifiedName);
  HTMLCollection getElementsByClassName(DOMString classNames);
  undefined insertAdjacentHTML(DOMString position, DOMString text);
  DOMRect getBoundingClientRect();
  object getClientRects();
  undefined scrollTo(optional ScrollToOptions options = {});
  undefined scrollTo(unrestricted double x, unrestricted double y);
};
Element includes ParentNode;
Element includes ChildNode;
[Exposed=Window] interface HTMLElement : Element {
  [SameObject, PutForwards=cssText] readonly attribute CSSStyleDeclaration style;
  readonly attribute long offsetWidth;
  readonly attribute long offsetHeight;
  readonly attribute long offsetLeft;
  readonly attribute long offsetTop;
  readonly attribute Element? offsetParent;
  attribute DOMString title;
  attribute boolean hidden;
  attribute boolean autofocus;
  [SameObject] readonly attribute object dataset;
  undefined click();
  undefined focus();
  undefined blur();
};
[Exposed=Window] interface DocumentFragment : Node {
  constructor();
  Element? getElementById(DOMString elementId);
};
DocumentFragment includes ParentNode;
[Exposed=Window] interface DOMImplementation {
  Document createHTMLDocument(optional DOMString title);
};
[Exposed=Window] interface TreeWalker {
  readonly attribute Node root;
  readonly attribute unsigned long whatToShow;
  readonly attribute object? filter;
  attribute Node currentNode;
  Node? parentNode();
  Node? firstChild();
  Node? lastChild();
  Node? previousSibling();
  Node? nextSibling();
  Node? previousNode();
  Node? nextNode();
};
[Exposed=Window] interface Document : Node {
  Attr createAttribute(DOMString localName);
  Attr createAttributeNS(DOMString? namespace, DOMString qualifiedName);
  TreeWalker createTreeWalker(Node root, optional unsigned long whatToShow = 4294967295, optional object? filter = null);
  [SameObject] readonly attribute DOMImplementation implementation;
  readonly attribute Element? documentElement;
  readonly attribute HTMLElement? head;
  readonly attribute HTMLElement? body;
  readonly attribute Element? activeElement;
  readonly attribute DOMString readyState;
  readonly attribute Element? currentScript;
  attribute DOMString title;
  Element createElement(DOMString localName);
  Element createElementNS(DOMString? namespace, DOMString qualifiedName);
  Text createTextNode(DOMString data);
  Comment createComment(DOMString data);
  DocumentFragment createDocumentFragment();
  Event createEvent(DOMString interfaceName);
  Element? getElementById(DOMString elementId);
  HTMLCollection getElementsByTagName(DOMString qualifiedName);
  HTMLCollection getElementsByClassName(DOMString classNames);
  Node importNode(Node node, optional boolean subtree = false);
  Node adoptNode(Node node);
};
Document includes ParentNode;
[Exposed=Window] interface CSSStyleDeclaration {
  attribute DOMString cssText;
  readonly attribute unsigned long length;
  DOMString item(unsigned long index);
  DOMString getPropertyValue(DOMString property);
  DOMString getPropertyPriority(DOMString property);
  undefined setProperty(DOMString property, [LegacyNullToEmptyString] DOMString value, optional [LegacyNullToEmptyString] DOMString priority = "");
  DOMString removeProperty(DOMString property);
};
[Exposed=Window] interface DOMRect {
  attribute unrestricted double x;
  attribute unrestricted double y;
  attribute unrestricted double width;
  attribute unrestricted double height;
  constructor(optional unrestricted double x = 0, optional unrestricted double y = 0, optional unrestricted double width = 0, optional unrestricted double height = 0);
  readonly attribute unrestricted double top;
  readonly attribute unrestricted double bottom;
  readonly attribute unrestricted double left;
  readonly attribute unrestricted double right;
  object toJSON();
};
[Exposed=Window] interface MutationObserver {
  constructor(MutationCallback callback);
  undefined observe(Node target, optional MutationObserverInit options = {});
  undefined disconnect();
  sequence<MutationRecord> takeRecords();
};
[Exposed=Window] interface MutationRecord {
  readonly attribute DOMString type;
  readonly attribute Node target;
  [SameObject] readonly attribute NodeList addedNodes;
  [SameObject] readonly attribute NodeList removedNodes;
  readonly attribute Node? previousSibling;
  readonly attribute Node? nextSibling;
  readonly attribute DOMString? attributeName;
  readonly attribute DOMString? attributeNamespace;
  readonly attribute DOMString? oldValue;
};
[Exposed=Window] interface Worker : EventTarget {
  constructor(USVString scriptURL, optional WorkerOptions options = {});
  undefined postMessage(any message);
  undefined terminate();
};
[Exposed=Window, Global=Window] interface Window : EventTarget {
  undefined queueMicrotask(VoidFunction callback);
  unsigned long requestAnimationFrame(FrameRequestCallback callback);
  undefined cancelAnimationFrame(unsigned long handle);
  long setTimeout(any handler, optional long timeout = 0, any... arguments);
  long setInterval(any handler, optional long timeout = 0, any... arguments);
  undefined clearTimeout(optional long handle = 0);
  undefined clearInterval(optional long handle = 0);
  CSSStyleDeclaration getComputedStyle(Element elt, optional DOMString? pseudoElt = null);
};
