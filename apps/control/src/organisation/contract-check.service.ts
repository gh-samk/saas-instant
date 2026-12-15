import { randomUUID } from 'crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  documentFromFlat,
  flatFromDocument,
  validateOrganisation,
  type Flat,
  type OrganisationDocument,
} from '@saas-instant/shared';
import { AUDIT_ACTION, AuditService } from '../audit/audit.service';
import type { InquirySource } from '../common/inquiry-source';
import { InstanceContractService } from '../instances/instance-contract.service';
import { IssuerConfigService } from '../invoices/document/issuer.config';
import { PrismaService } from '../prisma/prisma.service';
import { maskIban } from '@saas-instant/shared';
import { assertAllowedTarget, resolveAll, type Resolve } from './ssrf-guard';
import { AppNotFoundError } from '../subscriptions/subscription.errors';
import { ContractNotDeclaredError } from './organisation.errors';
import { ORGANISATION_HTTP, type OrganisationHttp, type OrganisationResponse } from './organisation-http';
import { CONTRACT_CHECK_SUBJECT, SIGNATURE_HEADER, verifySignature } from './organisation-signature';
import { creditorOf } from './organisation-sync.service';

/** Injektionsmarke der Namensauflösung. */
export const PROBE_RESOLVER = 'PROBE_RESOLVER';

export type ContractCheckId = 'read' | 'schema' | 'write' | 'conditional' | 'signature';

export interface ContractCheckItem {
  check: ContractCheckId;
  ok: boolean;
  /** Fester Text, nie ein Wortlaut der Instanz und nie ein Wert aus dem Datensatz. */
  detail: string;
}

export interface ContractCheckResult {
  passed: boolean;
  checkedAt: string;
  checks: ContractCheckItem[];
}

export interface ContractCheckInput {
  /** Adresse der Probe-Instanz (nur Ursprung, z. B. `https://probe.example.com`). */
  url: string;
  /** `ORGANISATION_TOKEN` der Probe-Instanz. */
  token: string;
  /** `ORGANISATION_SIGNING_KEY` der Probe-Instanz. */
  signingKey: string;
}

const SAMPLE: Flat = {
  'organisation.name': 'Vertragsprüfung',
  'contact.email': 'vertragspruefung@example.invalid',
};

const failure = (r: Extract<OrganisationResponse, { ok: false }>): string =>
  r.error === 'timeout'
    ? 'Die Instanz antwortet nicht rechtzeitig.'
    : r.error === 'rejected'
      ? 'Das Token wird abgelehnt (401/403).'
      : r.error === 'unreachable'
        ? 'Die Instanz ist nicht erreichbar.'
        : 'Die Antwort ist kein gültiges JSON oder zu groß.';

/**
 * „Vertrag prüfen": probiert den Instanz-Vertrag 2 gegen eine Probe-Instanz der App aus (Adresse und Token kommen vom
 * Admin, nichts davon wird gespeichert). Geprüft wird lesen, Schema, schreiben und die Signatur: Die Antwort auf das `PUT`
 * der Probe muss, wie eine Änderungsmeldung, signiert sein (`X-Organisation-Signature`, Nonce aus `X-Contract-Check`). Das
 * Ergebnis steht je App; der Abgleich läuft erst nach einer bestandenen Prüfung.
 */
@Injectable()
export class ContractCheckService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly instanceContract: InstanceContractService,
    @Inject(ORGANISATION_HTTP) private readonly http: OrganisationHttp,
    @Optional() private readonly issuer?: IssuerConfigService,
    /** Namensauflösung; auswechselbar für Tests. */
    @Optional() @Inject(PROBE_RESOLVER) private readonly resolve: Resolve = resolveAll,
  ) {}

  /**
   * Was die Probe zurückschickt: der gelesene Stand, so unverändert wie möglich (`meta`, `creditor`, `otherApps`, Mandat mit
   * derselben Maske und Referenz). Die volle IBAN darf nicht mit (Richtung zur App); eine konforme App behält dann ihre.
   * Ohne Datensatz (`404`) die Probedaten.
   */
  private probeBody(doc: unknown, creditor: OrganisationDocument['creditor']): OrganisationDocument {
    if (doc === null || typeof doc !== 'object') {
      return documentFromFlat(SAMPLE, { changedBy: null, changedAt: null, otherApps: [] }, creditor);
    }
    const copy = JSON.parse(JSON.stringify(doc)) as OrganisationDocument & { payment?: Record<string, unknown> };
    const payment = copy.payment;
    if (payment !== undefined && payment !== null && typeof payment === 'object') {
      const iban = payment['iban'];
      if (typeof iban === 'string' && (payment['ibanMasked'] === undefined || payment['ibanMasked'] === null)) payment['ibanMasked'] = maskIban(iban);
      delete payment['iban'];
    }
    return copy;
  }

  /**
   * ETag beim GET (`"r<Revision>"`), `428` ohne und `412` bei veraltetem `If-Match`. Gibt `true` zurück, wenn alles stimmt.
   * Die Proben schreiben nichts, was die Instanz nicht schon hat (siehe `probeBody`).
   */
  private async checkConditional(
    url: string,
    token: string,
    body: OrganisationDocument,
    read: OrganisationResponse,
    add: (check: ContractCheckId, ok: boolean, detail: string) => void,
  ): Promise<boolean> {
    const missing = read.ok && read.status === 404;
    const etag = read.ok ? read.headers['etag'] : undefined;
    if (!missing && (etag === undefined || !/^"r\d+"$/.test(etag))) {
      add('conditional', false, 'Das GET liefert kein ETag der Form "r<Revision>" (Kopfzeile ETag); die Probe schreibt deshalb nichts.');
      return false;
    }
    const revision = etag === undefined ? 0 : Number(/\d+/.exec(etag)![0]);
    const without = await this.http({ method: 'PUT', url, token, body, guarded: true });
    if (!without.ok || without.status !== 428) {
      add('conditional', false, `PUT ohne If-Match muss 428 ergeben (Antwort: ${without.ok ? without.status : 'keine'}).`);
      return false;
    }
    const stale = await this.http({ method: 'PUT', url, token, body, headers: { 'If-Match': `"r${revision + 1000}"` }, guarded: true });
    if (!stale.ok || stale.status !== 412) {
      add('conditional', false, `PUT mit veraltetem If-Match muss 412 ergeben und nichts schreiben (Antwort: ${stale.ok ? stale.status : 'keine'}).`);
      return false;
    }
    add('conditional', true, 'ETag, 428 bei fehlendem und 412 bei veraltetem If-Match stimmen.');
    return true;
  }

  async check(
    slug: string,
    input: ContractCheckInput,
    actor: { userId: string | null; name: string },
    source: InquirySource,
  ): Promise<ContractCheckResult> {
    const app = await this.prisma.app.findFirst({ where: { slug, active: true }, select: { id: true } });
    if (app === null) throw new AppNotFoundError(slug);
    const path = this.instanceContract.organisationPath(slug);
    if (path === null) throw new ContractNotDeclaredError(slug);
    // Das Ziel nennt ein Mensch: nur https (Loopback außerhalb des Betriebs), keine Zugangsdaten, keine internen Adressen.
    const url = `${(await assertAllowedTarget(input.url, this.resolve)).origin}${path}`;

    const checks: ContractCheckItem[] = [];
    const add = (check: ContractCheckId, ok: boolean, detail: string) => checks.push({ check, ok, detail });

    // 1. Lesen. Eine Instanz ohne Organisation antwortet 404; dann wird sie mit Probedaten angelegt.
    const read = await this.http({ method: 'GET', url, token: input.token, guarded: true });
    let doc: unknown = null;
    let readable = false;
    if (!read.ok) add('read', false, failure(read));
    else if (read.status === 404) {
      readable = true;
      add('read', true, 'Noch keine Organisation (404): sie wird mit Probedaten angelegt.');
    } else if (read.status >= 200 && read.status < 300) {
      readable = true;
      doc = read.body;
      add('read', true, 'GET antwortet.');
    } else add('read', false, `GET antwortet mit Status ${read.status}.`);

    // 2. Bedingtes Schreiben, OHNE den Datensatz zu verändern: Die Negativproben (ohne If-Match, veraltetes If-Match) schicken den
    //    gelesenen Stand unverändert zurück; eine konforme App weist beides ab, eine nicht konforme schreibt höchstens, was sie
    //    schon hat. Fällt eine Probe durch, wird abgebrochen, ohne den eigentlichen Schreibtest.
    const nonce = randomUUID();
    const body = this.probeBody(doc, await creditorOf(this.issuer));
    let afterWrite: unknown = doc;
    if (!readable) {
      add('conditional', false, 'Nicht geprüft, weil das Lesen scheitert.');
      add('write', false, 'Nicht geprüft, weil das Lesen scheitert.');
      add('signature', false, 'Nicht geprüft, weil das Lesen scheitert.');
    } else if (!(await this.checkConditional(url, input.token, body, read, add))) {
      add('write', false, 'Nicht geprüft, weil das bedingte Schreiben nicht stimmt (die Probe hat nichts geschrieben).');
      add('signature', false, 'Nicht geprüft, weil das bedingte Schreiben nicht stimmt.');
    } else {
      // 3. Der eine echte Schreibtest (und 5. die Signatur der Antwort): `If-Match` mit dem gelesenen ETag, bei `404` `*`.
      const etag = read.ok && read.status === 404 ? '*' : read.ok ? read.headers['etag'] : undefined;
      const write = await this.http({
        method: 'PUT',
        url,
        token: input.token,
        body,
        headers: { 'X-Contract-Check': nonce, ...(etag === undefined ? {} : { 'If-Match': etag }) },
        guarded: true,
      });
      if (!write.ok) {
        add('write', false, failure(write));
        add('signature', false, 'Nicht geprüft, weil das Schreiben scheitert.');
      } else if (write.status < 200 || write.status >= 300) {
        add('write', false, `PUT antwortet mit Status ${write.status}.`);
        add('signature', false, 'Nicht geprüft, weil das Schreiben scheitert.');
      } else {
        add('write', true, 'PUT wird angenommen.');
        const header = write.headers[SIGNATURE_HEADER];
        const verdict = verifySignature(input.signingKey, CONTRACT_CHECK_SUBJECT, header);
        if (header === undefined) add('signature', false, `Die Antwort auf PUT trägt keine Kopfzeile ${SIGNATURE_HEADER}.`);
        else if (verdict.kind === 'expired') add('signature', false, 'Der Zeitstempel der Signatur liegt außerhalb von fünf Minuten (Uhr oder Einheit Sekunden prüfen).');
        else if (verdict.kind !== 'ok') add('signature', false, 'Die Signatur stimmt nicht (Schlüssel oder Verfahren prüfen).');
        else if (verdict.nonce !== nonce) add('signature', false, 'Die Nonce der Signatur ist nicht die aus X-Contract-Check.');
        else add('signature', true, 'Die Signatur stimmt.');
        // Eine neu angelegte Organisation wird zum Schema-Test noch einmal gelesen.
        if (doc === null) {
          const again = await this.http({ method: 'GET', url, token: input.token, guarded: true });
          afterWrite = again.ok && again.status >= 200 && again.status < 300 ? again.body : undefined;
        }
      }
    }

    // 3. Schema.
    if (afterWrite === null || afterWrite === undefined) {
      add('schema', false, 'Es gibt kein Dokument, das sich prüfen ließe.');
    } else {
      const problems = validateOrganisation(afterWrite, 'fromApp');
      add('schema', problems.length === 0, problems.length === 0 ? 'Das Dokument entspricht dem Schema.' : `Abweichungen: ${problems.slice(0, 5).join(' ')}`);
    }

    const order: ContractCheckId[] = ['read', 'schema', 'conditional', 'write', 'signature'];
    checks.sort((a, b) => order.indexOf(a.check) - order.indexOf(b.check));
    const result: ContractCheckResult = { passed: checks.every((c) => c.ok), checkedAt: new Date().toISOString(), checks };
    await this.prisma.$transaction(async (tx) => {
      await tx.app.update({
        where: { id: app.id },
        data: { contractCheckPassed: result.passed, contractCheckedAt: new Date(result.checkedAt), contractCheckResult: result.checks as never },
      });
      await this.audit.log(
        {
          userId: actor.userId,
          actor: actor.name,
          action: AUDIT_ACTION.appContractChecked,
          objectType: 'App',
          objectId: app.id,
          afterValue: { app: slug, passed: result.passed, failed: checks.filter((c) => !c.ok).map((c) => c.check) },
          ip: source.ip,
          userAgent: source.userAgent,
        },
        tx,
      );
    });
    return result;
  }
}
