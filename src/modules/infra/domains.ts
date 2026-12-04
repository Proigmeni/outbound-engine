import type { DnsRecord } from '../../adapters/infra-provider/types.js';
import { expectedRecords } from '../../adapters/infra-provider/manual.js';
import { inTenantTx, type Tenant } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { registrableDomain } from '../../lib/email.js';
import { NotFoundError, PreconditionError, ValidationError } from '../../lib/errors.js';
import { assertTransition, type Transitions } from '../../lib/state-machine.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { verifyDomainDns, type DnsReport } from '../dns/index.js';
import type { AddDomainInput, InfraStatusInput } from './schemas.js';

type InfraStatus = 'PENDING' | 'WARMING' | 'ACTIVE' | 'PAUSED' | 'RETIRED';

/**
 * Domains have no warmup of their own (mailboxes do), so WARMING is unused here.
 * PENDING → ACTIVE and PAUSED → ACTIVE both pass the DNS gate.
 */
export const DOMAIN_TRANSITIONS: Transitions<InfraStatus> = {
  PENDING: ['ACTIVE', 'RETIRED'],
  WARMING: ['ACTIVE', 'PAUSED', 'RETIRED'],
  ACTIVE: ['PAUSED', 'RETIRED'],
  PAUSED: ['ACTIVE', 'RETIRED'],
  RETIRED: [],
};

export async function addDomain(
  t: Tenant,
  deps: Pick<Deps, 'infraProviders'>,
  input: AddDomainInput,
  actor: Actor,
): Promise<{ domain: Prisma.DomainModel; requiredRecords: DnsRecord[] }> {
  if (!registrableDomain(input.name)) {
    throw new ValidationError('Invalid domain', { issues: [{ path: 'body.name', message: 'not a registrable domain' }] });
  }

  let providerFields: { infraProvider: string; providerRef?: string; dkimSelector?: string; providerPayload?: Prisma.InputJsonValue } = {
    infraProvider: 'byo',
  };
  let requiredRecords = expectedRecords({ domainName: input.name });

  if (input.ownershipType === 'MANAGED') {
    const provider = deps.infraProviders.get(input.infraProvider);
    if (!provider) {
      throw new ValidationError('Unknown infra provider', {
        issues: [{ path: 'body.infraProvider', message: `known providers: ${[...deps.infraProviders.keys()].join(', ')}` }],
      });
    }
    // External call before the transaction: never hold a DB transaction open over the network.
    const provisioned = await provider.provisionDomain({ clientId: t.clientId, domainName: input.name, mailProvider: 'GOOGLE_WORKSPACE', ...(input.redirectUrl ? { redirectUrl: input.redirectUrl } : {}) });
    requiredRecords = provisioned.dnsRecords;
    providerFields = {
      infraProvider: provider.key,
      ...(provisioned.providerRef ? { providerRef: provisioned.providerRef } : {}),
      ...(provisioned.dkimSelector ? { dkimSelector: provisioned.dkimSelector } : {}),
      ...(provisioned.raw !== undefined ? { providerPayload: provisioned.raw as Prisma.InputJsonValue } : {}),
    };
  }

  return inTenantTx(t, async ({ db, clientId }) => {
    const domain = await db.domain.create({
      data: {
        clientId,
        name: input.name,
        ownershipType: input.ownershipType,
        redirectUrl: input.redirectUrl ?? null,
        ...providerFields,
        dkimSelector: input.dkimSelector ?? providerFields.dkimSelector ?? 'google',
        status: 'PENDING',
      },
    });
    await recordAudit(db, {
      actor,
      action: 'domain.added',
      entityType: 'Domain',
      entityId: domain.id,
      after: { name: domain.name, ownershipType: domain.ownershipType, infraProvider: domain.infraProvider },
    });
    return { domain, requiredRecords };
  });
}

/** Runs the DNS checks and stores the result on the domain. Does not change its status. */
export async function checkDomainDns(
  t: Tenant,
  deps: Pick<Deps, 'resolver' | 'now'>,
  domainId: string,
): Promise<{ domain: Prisma.DomainModel; report: DnsReport }> {
  const domain = await t.db.domain.findUnique({ where: { id: domainId } });
  if (!domain) throw new NotFoundError('Domain');

  const report = await verifyDomainDns(deps.resolver, domain, deps.now());
  const updated = await t.db.domain.update({
    where: { id: domainId },
    data: {
      spfOk: report.checks.spf.ok,
      dkimOk: report.checks.dkim.ok,
      dmarcOk: report.checks.dmarc.ok,
      mxOk: report.checks.mx.ok,
      redirectOk: report.checks.redirect?.ok ?? false,
      dnsReport: report as unknown as Prisma.InputJsonValue,
      dnsCheckedAt: deps.now(),
    },
  });
  return { domain: updated, report };
}

/**
 * Moves a domain through its lifecycle. Activation re-runs the DNS checks and is
 * refused with the missing records when they fail. Retiring a domain retires its
 * mailboxes too.
 */
export async function setDomainStatus(
  t: Tenant,
  deps: Pick<Deps, 'resolver' | 'now' | 'infraProviders'>,
  domainId: string,
  input: InfraStatusInput,
  actor: Actor,
): Promise<{ domain: Prisma.DomainModel; report?: DnsReport }> {
  const current = await t.db.domain.findUnique({ where: { id: domainId } });
  if (!current) throw new NotFoundError('Domain');
  assertTransition('Domain', DOMAIN_TRANSITIONS, current.status, input.status);
  if (current.status === input.status) return { domain: current };

  let report: DnsReport | undefined;
  if (input.status === 'ACTIVE') {
    ({ report } = await checkDomainDns(t, deps, domainId));
    if (!report.ok) {
      throw new PreconditionError(
        report.inconclusive ? 'DNS lookups failed; try again' : 'DNS records are missing or wrong',
        { checks: report.checks, missing: report.missing },
      );
    }
  }
  if (input.status === 'RETIRED' && current.ownershipType === 'MANAGED') {
    await deps.infraProviders.get(current.infraProvider)?.retireDomain(current.name);
  }

  const domain = await inTenantTx(t, async ({ db }) => {
    const updated = await db.domain.update({
      where: { id: domainId },
      data: {
        status: input.status,
        pauseReason: input.status === 'PAUSED' ? 'MANUAL' : null,
      },
    });
    if (input.status === 'RETIRED') {
      await db.mailbox.updateMany({ where: { domainId, status: { not: 'RETIRED' } }, data: { status: 'RETIRED' } });
    }
    await recordAudit(db, {
      actor,
      action: 'domain.status_changed',
      entityType: 'Domain',
      entityId: domainId,
      reason: input.reason,
      before: { status: current.status },
      after: { status: updated.status },
    });
    return updated;
  });
  return { domain, ...(report ? { report } : {}) };
}
