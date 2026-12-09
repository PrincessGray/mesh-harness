import {DatabaseSync} from "node:sqlite";
import {mkdirSync} from "node:fs";
import path from "node:path";
import os from "node:os";

export const homeKey=home=>process.platform==="win32"?path.resolve(home).toLowerCase():path.resolve(home);
export const ledgerPath=options=>path.join(options.stateDirectory||path.join(options.codexHome||process.env.CODEX_HOME||path.join(os.homedir(),".codex"),"codex-bridge"),"deepseek.sqlite");

export function openTurnLedger(file){
  mkdirSync(path.dirname(file),{recursive:true});
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS turns(
      id TEXT PRIMARY KEY,idem TEXT UNIQUE,thread TEXT NOT NULL,body TEXT NOT NULL,
      mode TEXT NOT NULL,route TEXT NOT NULL,origin TEXT,handoff TEXT,
      status TEXT NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL,
      launched INTEGER NOT NULL DEFAULT 0,pid INTEGER,reply TEXT,error TEXT,return_turn TEXT,return_status TEXT,
      approval_event TEXT);
    CREATE INDEX IF NOT EXISTS dsh_queue ON turns(thread,status);`);
  const cols=db.prepare("PRAGMA table_info(turns)").all().map(c=>c.name);
  if(!cols.includes("approval_event"))db.exec("ALTER TABLE turns ADD COLUMN approval_event TEXT");
  return db;
}

export function openLedger(file){
  const db=openTurnLedger(file);
  db.exec(`CREATE TABLE IF NOT EXISTS live_deliveries(
    id TEXT PRIMARY KEY REFERENCES turns(id),home TEXT NOT NULL,owner TEXT,lease INTEGER NOT NULL DEFAULT 0,
    admitted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS live_hosts(home TEXT PRIMARY KEY,seen INTEGER NOT NULL);`);

  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("CREATE TABLE IF NOT EXISTS empty_sessions(home TEXT NOT NULL,request_id TEXT NOT NULL,session_id TEXT NOT NULL,title TEXT NOT NULL,state TEXT NOT NULL,error TEXT,cwd TEXT,turn_id TEXT,PRIMARY KEY(home,request_id))");
    const columns=db.prepare("PRAGMA table_info(empty_sessions)").all().map(c=>c.name);
    if(!columns.includes("cwd"))db.exec("ALTER TABLE empty_sessions ADD COLUMN cwd TEXT");
    if(!columns.includes("turn_id"))db.exec("ALTER TABLE empty_sessions ADD COLUMN turn_id TEXT");
    db.exec("COMMIT");
  } catch(error) { db.exec("ROLLBACK"); db.close(); throw error; }
  return db;
}

