use super::{DocumentId, NodeId, PortResult, RequestId, Revision, Viewport};
pub type Headers = Vec<(String, String)>;
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReleaseLease {
    pub app: String,
    pub channel: String,
    pub release: String,
    pub origin: String,
    pub token: u64,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Entry {
    App { id: String, channel: String },
    Url(String),
    Local { base: String, bytes: Vec<u8> },
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub id: RequestId,
    pub document: DocumentId,
    pub url: String,
    pub method: String,
    pub headers: Headers,
    pub body: Vec<u8>,
    pub lease: Option<ReleaseLease>,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ResponsePart {
    Head {
        status: u16,
        final_url: String,
        headers: Headers,
    },
    Bytes(Vec<u8>),
    End,
    Cancelled,
    Failed(String),
}
pub trait ResponsePort {
    fn request(&mut self, request: Request) -> PortResult<()>;
    fn receive(&mut self, id: RequestId, part: ResponsePart) -> PortResult<()>;
    fn cancel(&mut self, id: RequestId);
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HtmlToken {
    Start(String, Headers),
    End(String),
    Text(String),
    Comment(String),
    Doctype(String),
    Eof,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct InsertionPoint {
    pub document: DocumentId,
    pub sequence: u64,
    pub script: NodeId,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ParserState {
    NeedBytes,
    Suspended(InsertionPoint),
    Complete,
}
pub trait ParserPort {
    fn feed(&mut self, doc: DocumentId, bytes: &[u8], eof: bool) -> PortResult<ParserState>;
    fn write(&mut self, point: InsertionPoint, markup: &str) -> PortResult<()>;
    fn resume(&mut self, point: InsertionPoint) -> PortResult<ParserState>;
    fn cancel(&mut self, doc: DocumentId);
}
pub trait TokenPort {
    fn emit(&mut self, doc: DocumentId, token: HtmlToken) -> PortResult<()>;
}
pub trait StylePort {
    fn invalidate(&mut self, node: NodeId, attribute: Option<&str>);
    fn computed(&mut self, node: NodeId, property: &str, viewport: Viewport) -> PortResult<String>;
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Blockers {
    pub parser: bool,
    pub script: bool,
    pub render: bool,
    pub load: bool,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Resource {
    pub request: Request,
    pub base: String,
    pub destination: String,
    pub mode: String,
    pub credentials: String,
    pub integrity: String,
    pub speculative: bool,
    pub blockers: Blockers,
}
pub trait ResourcePort {
    fn discover(&mut self, resource: Resource) -> PortResult<RequestId>;
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Queue {
    Blocking,
    Deferred,
    Async,
    DynamicOrdered,
    DynamicAsync,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Script {
    pub document: DocumentId,
    pub node: NodeId,
    pub source: String,
    pub base: String,
    pub module: bool,
    pub queue: Queue,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Evaluation {
    Complete,
    Awaiting(RequestId),
    Exception(String),
}
pub trait ExecutionPort {
    fn execute(&mut self, script: Script) -> PortResult<Evaluation>;
    fn resolve_module(&self, base: &str, specifier: &str) -> PortResult<String>;
    fn microtasks(&mut self, document: DocumentId) -> PortResult<usize>;
    fn frame(&mut self, document: DocumentId, monotonic_ns: u64) -> PortResult<()>;
    fn close(&mut self, document: DocumentId);
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LaunchSignal {
    Mounted(Revision),
    Presented {
        revision: Revision,
        monotonic_ns: u64,
    },
    Initialized,
    Failed(String),
    Background,
    Closed,
}
pub trait LaunchPort {
    fn begin(&mut self, entry: Entry) -> PortResult<RequestId>;
    fn pin(&mut self, id: RequestId) -> PortResult<Option<ReleaseLease>>;
    fn signal(&mut self, doc: DocumentId, signal: LaunchSignal) -> PortResult<()>;
    fn release(&mut self, lease: ReleaseLease);
}
