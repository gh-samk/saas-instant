// SQLite-Sicherung ueber docker exec im App-Container. Der Docker-Proxy erlaubt kein Anlegen von Hilfscontainern
// (nur exec/start/stop), und die App-Images haben kein sqlite3, aber node: Die Skripte nutzen `node:sqlite`
// (Node >= 22.13, ohne Flag). shortcut: aelteres Node im Image faellt mit klarer Fehlermeldung durch, dann Image anheben.

/**
 * Argument 1 = Pfad der Datenbank. Schreibt eine konsistente Kopie (VACUUM INTO, auch mit WAL im Betrieb) auf stdout.
 * Die unverschluesselte Arbeitskopie ist nur fuer den Nutzer lesbar (umask 077) und wird vor dem Streamen geloescht
 * (Lesen ueber den offenen fd), damit sie bei Abbruch (EPIPE, SIGTERM) nicht liegen bleibt. shortcut: bei SIGKILL laeuft kein Aufraeumen, dann kann ein leeres 0700-Verzeichnis
 * (si-backup-*) zurueckbleiben (Arbeitskopie nur, wenn der Kill vor dem Loeschen kam), bei Bedarf manuell entfernen.
 * Sie liegt in einem frisch angelegten privaten Verzeichnis (mkdtemp), nicht unter vorhersagbarem Namen im gemeinsamen tmpdir.
 */
const BACKUP_SCRIPT = `
const {DatabaseSync}=require('node:sqlite'),fs=require('fs'),os=require('os'),path=require('path');
let d;const rm=()=>{if(d)fs.rmSync(d,{recursive:true,force:true})};
process.umask(0o077);process.stdout.on('error',()=>{rm();process.exit(1)});
(async()=>{try{
d=fs.mkdtempSync(path.join(os.tmpdir(),'si-backup-'));const tmp=path.join(d,'c.db');
const db=new DatabaseSync(process.argv[1],{readOnly:true});db.exec('PRAGMA busy_timeout=10000');db.prepare('VACUUM INTO ?').run(tmp);db.close();
const c=new DatabaseSync(tmp,{readOnly:true});const r=c.prepare('PRAGMA integrity_check').all();c.close();
if(r.length!==1||r[0].integrity_check!=='ok')throw new Error('integrity_check: '+JSON.stringify(r).slice(0,200));
const fd=fs.openSync(tmp,'r');fs.unlinkSync(tmp);
await new Promise((ok,no)=>{const s=fs.createReadStream(null,{fd});s.on('error',no);s.on('end',ok);s.pipe(process.stdout,{end:false})});
}catch(e){console.error(e.message);process.exitCode=1}finally{rm()}})();
`;

/**
 * Argument 1 = Pfad der Datenbank. Liest die Kopie von stdin und prueft sie: SQLite-Kopfzeile, Groesse >= 512,
 * Groesse == page_count*page_size (faengt leere/abgeschnittene Eingaben, die integrity_check durchlaesst) und
 * integrity_check. Dann bekommt sie Modus und Besitzer der alten Datei (sonst des Verzeichnisses, 0644) und ersetzt
 * sie per rename (gleiches Verzeichnis, atomar); danach werden -wal und -shm der alten Datei entfernt
 * (scheitert etwas, bleibt die alte Datei samt WAL unberuehrt). Reste frueherer abgebrochener Laeufe
 * (<datei>.restore-<zahl>, nur Dateien/Symlinks, keine Verzeichnisse) werden vorab entfernt; ein Symlink als Pfad wird
 * aufgeloest, sodass die Zieldatei und nicht der Link ersetzt wird (hängender Link/Schleife: Abbruch mit Exit 1, nichts angelegt); die Arbeitsdatei ist bis zum chmod 0600.
 */
const RESTORE_SCRIPT = `
const {DatabaseSync}=require('node:sqlite'),fs=require('fs'),path=require('path');
let dest=process.argv[1];try{dest=fs.realpathSync(dest)}catch{let l;try{l=fs.lstatSync(dest)}catch{}if(l&&l.isSymbolicLink()){console.error('Symlink ohne aufloesbares Ziel');process.exit(1)}}
const dir=path.dirname(dest),pre=path.basename(dest)+'.restore-',tmp=dest+'.restore-'+process.pid;
(async()=>{try{
for(const f of fs.readdirSync(dir))if(f.startsWith(pre)&&/^[0-9]+$/.test(f.slice(pre.length))){const p=path.join(dir,f);if(!fs.lstatSync(p).isDirectory())fs.rmSync(p,{force:true})}
await require('stream/promises').pipeline(process.stdin,fs.createWriteStream(tmp,{mode:0o600}));
const size=fs.statSync(tmp).size,h=Buffer.alloc(16),fd=fs.openSync(tmp,'r');fs.readSync(fd,h,0,16,0);fs.closeSync(fd);
if(size<512||h.toString('latin1')!=='SQLite format 3\\0')throw new Error('keine SQLite-Datenbank ('+size+' Bytes)');
const c=new DatabaseSync(tmp,{readOnly:true});const r=c.prepare('PRAGMA integrity_check').all();
const n=c.prepare('PRAGMA page_count').get().page_count*c.prepare('PRAGMA page_size').get().page_size;c.close();
if(r.length!==1||r[0].integrity_check!=='ok')throw new Error('integrity_check: '+JSON.stringify(r).slice(0,200));
if(n!==size)throw new Error('Groesse '+size+' passt nicht zu page_count*page_size '+n);
let st;try{st=fs.statSync(dest)}catch{const d=fs.statSync(dir);st={mode:0o644,uid:d.uid,gid:d.gid}}
fs.chmodSync(tmp,st.mode&0o7777);try{fs.chownSync(tmp,st.uid,st.gid)}catch{}
fs.renameSync(tmp,dest);fs.rmSync(dest+'-wal',{force:true});fs.rmSync(dest+'-shm',{force:true});
}catch(e){console.error(e.message);process.exitCode=1;fs.rmSync(tmp,{force:true})}})();
`;

export const sqliteBackupCmd = (dbPath: string): string[] => ['node', '--no-warnings', '-e', BACKUP_SCRIPT, dbPath];
export const sqliteRestoreCmd = (dbPath: string): string[] => ['node', '--no-warnings', '-e', RESTORE_SCRIPT, dbPath];
