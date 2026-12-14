//! The document thread owns all storage access. A scope is derived only from
//! the admitted document, never from a string supplied by a web application.
use crate::{
    contract::{PortError, PortResult, Principal, StoragePort},
    policy::DocumentPolicy,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use std::{cell::RefCell, path::Path, rc::Rc};

const MAX_KEY: usize = 64 << 10;
const LOCAL: u64 = 5 << 20;
const DATA: u64 = 32 << 20;
const CACHE: u64 = 64 << 20;

fn sql<T>(result: rusqlite::Result<T>) -> PortResult<T> {
    result.map_err(|err| match err.sqlite_error_code() {
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
            PortError::Busy
        }
        Some(rusqlite::ErrorCode::DiskFull) => PortError::Quota,
        _ => PortError::Io,
    })
}

pub(crate) fn digest(data: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(data))
}
pub(crate) fn scope(fields: &[&str]) -> String {
    let mut h = Sha256::new();
    for item in fields {
        h.update((item.len() as u64).to_le_bytes());
        h.update(item.as_bytes());
    }
    format!("{:x}", h.finalize())
}

#[derive(Clone)]
pub struct Database(Rc<RefCell<Connection>>);
impl Database {
    pub fn memory() -> PortResult<Self> {
        Self::init(sql(Connection::open_in_memory())?)
    }
    pub fn open(file: impl AsRef<Path>) -> PortResult<Self> {
        Self::init(sql(Connection::open(file))?)
    }
    fn init(db: Connection) -> PortResult<Self> {
        sql(db.busy_timeout(std::time::Duration::from_millis(50)))?;
        sql(db.execute_batch("PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;
            CREATE TABLE IF NOT EXISTS dp_values(
                bucket TEXT NOT NULL,key TEXT NOT NULL,value BLOB NOT NULL,UNIQUE(bucket,key)
            );
            CREATE TABLE IF NOT EXISTS dp_generation(bucket TEXT PRIMARY KEY, revision INTEGER NOT NULL);"))?;
        Ok(Self(Rc::new(RefCell::new(db))))
    }
    pub(crate) fn bucket(&self, id: String, quota: u64) -> Bucket {
        Bucket {
            db: self.clone(),
            id,
            quota,
        }
    }
    pub fn document(&self, policy: &DocumentPolicy, tab: &str) -> PortResult<Areas> {
        let cache = policy.cache()?;
        let p = &cache.data;
        let data = scope(&[
            &p.origin,
            &p.account,
            p.app.as_deref().unwrap_or(""),
            p.channel.as_deref().unwrap_or(""),
        ]);
        let cached = scope(&[&data, cache.release.as_deref().unwrap_or("")]);
        if tab.is_empty() || tab.len() > 1024 {
            return Err(PortError::Invalid);
        }
        let area =
            |prefix: &str, namespace: &str, limit| self.bucket(scope(&[prefix, namespace]), limit);
        Ok(Areas {
            policy: policy.clone(),
            local: area("local", &data, LOCAL),
            session: area("session", &scope(&[&data, tab]), LOCAL),
            indexed: area("idb", &data, DATA),
            caches: area("cache-storage", &cached, CACHE),
            service: area("sw", &cached, DATA),
            http: area("http", &cached, CACHE),
        })
    }
}

#[derive(Clone)]
pub(crate) struct Bucket {
    db: Database,
    id: String,
    quota: u64,
}
impl Bucket {
    pub(crate) fn get(&self, key: &str) -> PortResult<Option<Vec<u8>>> {
        let db = self.db.0.try_borrow().map_err(|_| PortError::Busy)?;
        sql(db
            .query_row(
                "SELECT value FROM dp_values WHERE bucket=? AND key=?",
                params![self.id, key],
                |row| row.get(0),
            )
            .optional())
    }
    pub(crate) fn keys(&self) -> PortResult<Vec<String>> {
        let db = self.db.0.try_borrow().map_err(|_| PortError::Busy)?;
        let mut stmt = sql(db.prepare("SELECT key FROM dp_values WHERE bucket=? ORDER BY rowid"))?;
        let rows = sql(stmt.query_map([&self.id], |r| r.get::<_, String>(0)))?;
        sql(rows.collect())
    }
    pub(crate) fn revision(&self) -> PortResult<u64> {
        let db = self.db.0.try_borrow().map_err(|_| PortError::Busy)?;
        sql(db
            .query_row(
                "SELECT revision FROM dp_generation WHERE bucket=?",
                [&self.id],
                |row| row.get(0),
            )
            .optional())
        .and_then(|v: Option<i64>| v.unwrap_or(0).try_into().map_err(|_| PortError::Io))
    }
    pub(crate) fn apply(
        &self,
        revision: Option<u64>,
        changes: &[(String, Option<Vec<u8>>)],
        clear: bool,
    ) -> PortResult<u64> {
        self.apply_checked(revision, changes, clear, None)
    }
    // Keep a separate invalidation counter. Two concurrent GETs may both
    // populate the cache, but neither may repopulate it after a mutation.
    fn http_epoch_key(&self) -> String {
        format!("invalidated:{}", self.id)
    }
    fn read_epoch(&self, db: &Connection) -> PortResult<u64> {
        sql(db
            .query_row(
                "SELECT revision FROM dp_generation WHERE bucket=?",
                [self.http_epoch_key()],
                |row| row.get::<_, i64>(0),
            )
            .optional())
        .and_then(|v| v.unwrap_or_default().try_into().map_err(|_| PortError::Io))
    }
    pub(crate) fn http_epoch(&self) -> PortResult<u64> {
        let db = self.db.0.try_borrow().map_err(|_| PortError::Busy)?;
        self.read_epoch(&db)
    }
    pub(crate) fn invalidate_http(&self, prefixes: &[String]) -> PortResult<()> {
        let mut db = self.db.0.try_borrow_mut().map_err(|_| PortError::Busy)?;
        let tx = sql(db.transaction_with_behavior(TransactionBehavior::Immediate))?;
        for prefix in prefixes {
            // The prefix is a hex digest plus ':', never an SQL wildcard.
            sql(tx.execute(
                "DELETE FROM dp_values WHERE bucket=? AND key GLOB ?",
                params![self.id, format!("{prefix}*")],
            ))?;
        }
        sql(tx.execute(
            "INSERT INTO dp_generation(bucket,revision) VALUES(?,1)
            ON CONFLICT(bucket) DO UPDATE SET revision=revision+1",
            [self.http_epoch_key()],
        ))?;
        sql(tx.commit())
    }
    pub(crate) fn apply_http(
        &self,
        epoch: u64,
        changes: &[(String, Option<Vec<u8>>)],
    ) -> PortResult<()> {
        self.apply_checked(None, changes, false, Some(epoch))
            .map(drop)
    }
    fn apply_checked(
        &self,
        revision: Option<u64>,
        changes: &[(String, Option<Vec<u8>>)],
        clear: bool,
        epoch: Option<u64>,
    ) -> PortResult<u64> {
        let mut db = self.db.0.try_borrow_mut().map_err(|_| PortError::Busy)?;
        let tx = sql(db.transaction_with_behavior(TransactionBehavior::Immediate))?;
        if let Some(epoch) = epoch
            && self.read_epoch(&tx)? != epoch
        {
            return Err(PortError::Stale);
        }
        let previous: i64 = sql(tx
            .query_row(
                "SELECT revision FROM dp_generation WHERE bucket=?",
                [&self.id],
                |r| r.get(0),
            )
            .optional())?
        .unwrap_or(0);
        if previous < 0 || revision.is_some_and(|r| r != previous as u64) {
            return Err(PortError::Stale);
        }
        let next = previous.checked_add(1).ok_or(PortError::Quota)?;
        if clear {
            sql(tx.execute("DELETE FROM dp_values WHERE bucket=?", [&self.id]))?;
        }
        for (key, item) in changes {
            if key.len() > MAX_KEY || item.as_ref().is_some_and(|v| v.len() as u64 > self.quota) {
                return Err(PortError::Quota);
            }
            if let Some(value) = item {
                sql(tx.execute(
                    "INSERT INTO dp_values(bucket,key,value) VALUES(?,?,?)
                    ON CONFLICT(bucket,key) DO UPDATE SET value=excluded.value",
                    params![self.id, key, value],
                ))?;
            } else {
                sql(tx.execute(
                    "DELETE FROM dp_values WHERE bucket=? AND key=?",
                    params![self.id, key],
                ))?;
            }
        }
        let bytes: i64 = sql(tx.query_row(
            "SELECT COALESCE(sum(length(CAST(key AS BLOB))+length(value)+16),0)
            FROM dp_values WHERE bucket=?",
            [&self.id],
            |r| r.get(0),
        ))?;
        if bytes as u64 > self.quota {
            return Err(PortError::Quota);
        }
        sql(tx.execute(
            "INSERT INTO dp_generation(bucket,revision) VALUES(?,?)
            ON CONFLICT(bucket) DO UPDATE SET revision=excluded.revision",
            params![self.id, next],
        ))?;
        sql(tx.commit())?;
        Ok(next as u64)
    }
    pub(crate) fn put(&self, key: &str, value: Option<Vec<u8>>) -> PortResult<()> {
        self.apply(None, &[(key.into(), value)], false).map(drop)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Area {
    Local,
    Session,
    IndexedDb,
    CacheStorage,
}
#[derive(Clone)]
pub struct Areas {
    policy: DocumentPolicy,
    local: Bucket,
    session: Bucket,
    indexed: Bucket,
    caches: Bucket,
    pub(crate) service: Bucket,
    pub(crate) http: Bucket,
}
impl Areas {
    fn area(&self, type_: Area) -> PortResult<&Bucket> {
        self.policy.require_live()?;
        Ok(match type_ {
            Area::Local => &self.local,
            Area::Session => &self.session,
            Area::IndexedDb => &self.indexed,
            Area::CacheStorage => &self.caches,
        })
    }
    pub fn read(&self, area: Area, key: &str) -> PortResult<Option<Vec<u8>>> {
        self.area(area)?.get(key)
    }
    pub fn keys(&self, area: Area) -> PortResult<Vec<String>> {
        self.area(area)?.keys()
    }
    pub fn write(&self, area: Area, key: &str, value: Option<Vec<u8>>) -> PortResult<()> {
        self.area(area)?.put(key, value)
    }
    pub fn clear(&self, area: Area) -> PortResult<()> {
        self.area(area)?.apply(None, &[], true).map(drop)
    }
    pub fn revision(&self, area: Area) -> PortResult<u64> {
        self.area(area)?.revision()
    }
    pub fn commit(
        &self,
        area: Area,
        revision: u64,
        changes: &[(String, Option<Vec<u8>>)],
    ) -> PortResult<u64> {
        self.area(area)?.apply(Some(revision), changes, false)
    }
}
impl StoragePort for Areas {
    fn get(&self, principal: &Principal, key: &str) -> PortResult<Option<Vec<u8>>> {
        if principal != self.policy.principal() {
            return Err(PortError::Denied);
        }
        self.read(Area::Local, key)
    }
    fn put(&mut self, principal: &Principal, key: &str, value: Option<&[u8]>) -> PortResult<()> {
        if principal != self.policy.principal() {
            return Err(PortError::Denied);
        }
        self.write(Area::Local, key, value.map(|v| v.to_vec()))
    }
}
impl Areas {
    /// Native registrations, outside of the public CacheStorage keyspace.
    pub(crate) fn save_registration(&self, scope: &str, value: Option<Vec<u8>>) -> PortResult<()> {
        self.policy.require_live()?;
        self.service.put(scope, value)
    }
    pub(crate) fn scopes(&self) -> PortResult<Vec<String>> {
        self.policy.require_live()?;
        self.service.keys()
    }
    pub fn registration(&self, scope: &str) -> PortResult<Option<Vec<u8>>> {
        self.policy.require_live()?;
        self.service.get(scope)
    }
}

impl Areas {
    pub(crate) fn operation(&self, data: &serde_json::Value) -> PortResult<serde_json::Value> {
        use serde_json::json;
        let area = match data["area"].as_str() {
            Some("local") => Area::Local,
            Some("session") => Area::Session,
            Some("indexed") => Area::IndexedDb,
            Some("caches") => Area::CacheStorage,
            _ => return Err(PortError::Invalid),
        };
        let key = data["key"].as_str().unwrap_or_default();
        let value = || data["value"].as_str().map(|v| v.as_bytes().to_vec());
        match data["op"].as_str() {
            Some("get") => Ok(json!(
                self.read(area, key)?
                    .map(|v| String::from_utf8(v).map_err(|_| PortError::Invalid))
                    .transpose()?
            )),
            Some("keys") => Ok(json!(self.keys(area)?)),
            Some("revision") => Ok(json!(self.revision(area)?)),
            Some("commit") => Ok(json!(self.commit(
                area,
                data["revision"].as_u64().ok_or(PortError::Invalid)?,
                &[(key.to_string(), value())]
            )?)),
            Some("set") => {
                self.write(area, key, value())?;
                Ok(json!(null))
            }
            Some("clear") => {
                self.clear(area)?;
                Ok(json!(null))
            }
            _ => Err(PortError::Invalid),
        }
    }
}
