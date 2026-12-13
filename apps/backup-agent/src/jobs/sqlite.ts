// SQLite-Sicherung ueber docker exec im App-Container. Der Docker-Proxy erlaubt kein Anlegen von Hilfscontainern
// (nur exec/start/stop), und die App-Images haben kein sqlite3, aber node: Die Skripte nutzen `node:sqlite`
// (Node >= 22.13, ohne Flag). shortcut: aelteres Node im Image faellt mit klarer Fehlermeldung durch, dann Image anheben.

/** Argument 1 = Pfad der Datenbank. Schreibt eine konsistente Kopie (VACUUM INTO, auch mit WAL im Betrieb) auf stdout. */
const BACKUP_SCRIPT = `
const {DatabaseSync}=require('node:sqlite'),fs=require('fs'),os=require('os'),path=require('path');
const tmp=path.join(os.tmpdir(),'si-backup-'+process.pid+'.db');
(async()=>{try{
const db=new DatabaseSync(process.argv[1],{readOnly:true});db.exec('PRAGMA busy_timeout=10000');db.prepare('VACUUM INTO ?').run(tmp);db.close();
const c=new DatabaseSync(tmp,{readOnly:true});const r=c.prepare('PRAGMA integrity_check').all();c.close();
if(r.length!==1||r[0].integrity_check!=='ok')throw new Error('integrity_check: '+JSON.stringify(r).slice(0,200));
await new Promise((ok,no)=>{const s=fs.createReadStream(tmp);s.on('error',no);s.on('end',ok);s.pipe(process.stdout,{end:false})});
}catch(e){console.error(e.message);process.exitCode=1}finally{fs.rmSync(tmp,{force:true})}})();
`;

/**
 * Argument 1 = Pfad der Datenbank. Liest die Kopie von stdin, prueft sie (integrity_check) und ersetzt die Datei
 * per rename (gleiches Verzeichnis, atomar); danach werden -wal und -shm der alten Datei entfernt
 * (scheitert der Austausch, bleibt die alte Datei samt WAL unberuehrt).
 */
const RESTORE_SCRIPT = `
const {DatabaseSync}=require('node:sqlite'),fs=require('fs');
const dest=process.argv[1],tmp=dest+'.restore-'+process.pid;
(async()=>{try{
await require('stream/promises').pipeline(process.stdin,fs.createWriteStream(tmp,{mode:0o600}));
const c=new DatabaseSync(tmp,{readOnly:true});const r=c.prepare('PRAGMA integrity_check').all();c.close();
if(r.length!==1||r[0].integrity_check!=='ok')throw new Error('integrity_check: '+JSON.stringify(r).slice(0,200));
fs.renameSync(tmp,dest);fs.rmSync(dest+'-wal',{force:true});fs.rmSync(dest+'-shm',{force:true});
}catch(e){console.error(e.message);process.exitCode=1;fs.rmSync(tmp,{force:true})}})();
`;

export const sqliteBackupCmd = (dbPath: string): string[] => ['node', '--no-warnings', '-e', BACKUP_SCRIPT, dbPath];
export const sqliteRestoreCmd = (dbPath: string): string[] => ['node', '--no-warnings', '-e', RESTORE_SCRIPT, dbPath];
