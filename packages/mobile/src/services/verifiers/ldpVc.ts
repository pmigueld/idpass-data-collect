/*
 * Licensed to the Association pour la cooperation numerique (ACN) under one
 * or more contributor license agreements. See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership. The ACN licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

/**
 * Offline JSON-LD (`ldp_vc`) Verifiable Credential verifier — the format the
 * stock MOSIP Inji Wallet renders as a compact, scannable QR (no embedded X.509
 * chain, unlike Certify's `vc+sd-jwt`). Supports the `Ed25519Signature2020`
 * Data-Integrity suite used by the stock Inji `FarmerCredential`.
 *
 * Trust is pinned + offline: the issuer key comes from the tenant `inji` config,
 * never from the network. Canonicalization uses a fail-closed document loader —
 * any `@context` the credential references must be bundled or the verify aborts.
 *
 * Verify-data per the suite: `SHA-256(canonical proofConfig) ||
 * SHA-256(canonical credentialDoc)`, Ed25519-verified against the issuer key.
 */
import * as jsonldMod from 'jsonld'
import sodium from 'libsodium-wrappers'
import { createOfflineDocumentLoader } from './jsonldContexts'
import type { InjiTrustedIssuer } from '@/utils/formIoUtils'
import { VcRejectReason, type VcResult } from '../injiVcService'

// jsonld ships as CJS; pick up the callable under both interop shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const jsonld: any = (jsonldMod as any).default ?? jsonldMod

const SUPPORTED_PROOF_TYPES = new Set(['Ed25519Signature2020'])

// --- base58btc (multibase 'z') decode for the proofValue ---
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58Decode(s: string): Uint8Array {
  let n = 0n
  for (const c of s) {
    const v = B58.indexOf(c)
    if (v < 0) throw new Error('invalid base58')
    n = n * 58n + BigInt(v)
  }
  const bytes: number[] = []
  while (n > 0n) {
    bytes.unshift(Number(n % 256n))
    n /= 256n
  }
  for (const c of s) {
    if (c === '1') bytes.unshift(0)
    else break
  }
  return Uint8Array.from(bytes)
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle
  if (subtle) {
    return new Uint8Array(await subtle.digest('SHA-256', bytes as BufferSource))
  }
  await sodium.ready
  return sodium.crypto_hash_sha256(bytes)
}

function normalizeB64url(s: string): string {
  return s
    .trim()
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function decodeB64url(s: string): Uint8Array {
  const b64 = normalizeB64url(s).replace(/-/g, '+').replace(/_/g, '/')
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4))
  const padded = b64 + pad
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) {
    throw new Error('invalid base64url')
  }
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

function parseEd25519PublicKeyBytes(x: string): Uint8Array | null {
  try {
    const bytes = decodeB64url(x)
    return bytes.length === 32 ? bytes : null
  } catch {
    return null
  }
}

function isEd25519UnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: string }).name
  if (name === 'DataError' || name === 'OperationError') return false
  if (name === 'NotSupportedError') return true
  const msg = (err as { message?: string }).message?.toLowerCase() ?? ''
  return msg.includes('not supported') || msg.includes('unrecognized')
}

/**
 * Verify an Ed25519 signature using WebCrypto when available, falling back to
 * `libsodium-wrappers` on older Chromium/Android WebViews where `crypto.subtle`
 * is missing or does not support Ed25519 (`NotSupportedError`).
 */
async function verifyEd25519(
  publicKeyB64: string,
  publicKeyBytes: Uint8Array,
  signatureBytes: Uint8Array,
  verifyDataBytes: Uint8Array
): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle
  if (subtle) {
    try {
      const key = await subtle.importKey(
        'jwk',
        { kty: 'OKP', crv: 'Ed25519', x: normalizeB64url(publicKeyB64) },
        { name: 'Ed25519' },
        false,
        ['verify']
      )
      return await subtle.verify(
        { name: 'Ed25519' },
        key,
        signatureBytes as BufferSource,
        verifyDataBytes as BufferSource
      )
    } catch (err) {
      if (!isEd25519UnsupportedError(err)) {
        throw err
      }
    }
  }

  await sodium.ready
  if (signatureBytes.length !== sodium.crypto_sign_BYTES) {
    return false
  }
  return sodium.crypto_sign_verify_detached(signatureBytes, verifyDataBytes, publicKeyBytes)
}

type Json = Record<string, unknown>

async function canonize(doc: unknown): Promise<string> {
  return jsonld.canonize(doc, {
    algorithm: 'URDNA2015',
    format: 'application/n-quads',
    documentLoader: createOfflineDocumentLoader()
  })
}

/**
 * Compute Ed25519Signature2020 verify-data: hash the canonicalized proof options
 * (proof without `proofValue`, sharing the document's `@context`), hash the
 * canonicalized document (without `proof`), concatenate hash(proof)||hash(doc).
 */
async function buildVerifyData(doc: Json, proof: Json): Promise<Uint8Array> {
  const docNoProof: Json = { ...doc }
  delete docNoProof.proof
  const proofConfig: Json = { ...proof, '@context': doc['@context'] }
  delete proofConfig.proofValue

  const [canonProof, canonDoc] = await Promise.all([canonize(proofConfig), canonize(docNoProof)])
  const enc = new TextEncoder()
  const out = new Uint8Array(64)
  out.set(await sha256(enc.encode(canonProof)), 0)
  out.set(await sha256(enc.encode(canonDoc)), 32)
  return out
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (v == null) return []
  return Array.isArray(v) ? v : [v]
}

function collectTypes(doc: Json): string[] {
  const out = new Set<string>()
  for (const t of asArray(doc.type as string | string[] | undefined)) {
    if (typeof t === 'string') out.add(t)
  }
  return Array.from(out)
}

function resolveIssuerId(doc: Json): string | undefined {
  const iss = doc.issuer
  if (typeof iss === 'string') return iss
  if (iss && typeof iss === 'object' && typeof (iss as Json).id === 'string') {
    return (iss as Json).id as string
  }
  return undefined
}

function epochSeconds(iso: unknown): number | undefined {
  if (typeof iso !== 'string') return undefined
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000)
}

/**
 * Verify a JSON-LD VC object (already PixelPass-decoded into an object by the
 * orchestrator). Resolves the issuer offline from the tenant trust registry,
 * canonicalizes with a fail-closed loader, and Ed25519-verifies the proof.
 */
export async function verifyLdp(
  doc: Json,
  injiConfig: { trustedIssuers: InjiTrustedIssuer[] }
): Promise<VcResult> {
  const proof = asArray(doc.proof as Json | Json[] | undefined)[0]
  if (!proof || typeof proof !== 'object') {
    return { ok: false, reason: VcRejectReason.MALFORMED }
  }
  if (typeof proof.type !== 'string' || !SUPPORTED_PROOF_TYPES.has(proof.type)) {
    return { ok: false, reason: VcRejectReason.UNSUPPORTED_FORMAT }
  }
  if (typeof proof.proofValue !== 'string' || !proof.proofValue.startsWith('z')) {
    return { ok: false, reason: VcRejectReason.MALFORMED }
  }

  const issuerId = resolveIssuerId(doc)
  if (!issuerId) {
    return { ok: false, reason: VcRejectReason.MALFORMED }
  }

  // Resolve a trusted issuer: match issuerId, and when verificationMethod is a
  // DID-fragment, require it to belong to the same issuer DID (no cross-issuer key).
  const vm = typeof proof.verificationMethod === 'string' ? proof.verificationMethod : ''
  const issuer = injiConfig.trustedIssuers.find(
    (t) => t.issuerId === issuerId && (!vm || vm === issuerId || vm.startsWith(`${issuerId}#`) || vm.startsWith(issuerId))
  )
  if (!issuer?.publicKey.ed25519) {
    return { ok: false, reason: VcRejectReason.UNKNOWN_ISSUER }
  }

  const publicKeyBytes = parseEd25519PublicKeyBytes(issuer.publicKey.ed25519)
  if (!publicKeyBytes) {
    return { ok: false, reason: VcRejectReason.UNKNOWN_ISSUER }
  }

  let ok: boolean
  try {
    const data = await buildVerifyData(doc, proof)
    const sig = base58Decode((proof.proofValue as string).slice(1))
    ok = await verifyEd25519(issuer.publicKey.ed25519, publicKeyBytes, sig, data)
  } catch {
    // Canonicalization failure (un-bundled context) or malformed signature.
    return { ok: false, reason: VcRejectReason.INVALID_SIGNATURE }
  }
  if (!ok) {
    return { ok: false, reason: VcRejectReason.INVALID_SIGNATURE }
  }

  // Validity window (ISO dates, unlike JWT exp/nbf).
  const now = Math.floor(Date.now() / 1000)
  const issuedAt = epochSeconds(doc.issuanceDate) ?? epochSeconds((doc as Json).validFrom)
  const expiresAt = epochSeconds(doc.expirationDate) ?? epochSeconds((doc as Json).validUntil)
  if (issuedAt != null && issuedAt > now + 300) {
    return { ok: false, reason: VcRejectReason.NOT_YET_VALID }
  }
  if (expiresAt != null && expiresAt < now) {
    return { ok: false, reason: VcRejectReason.EXPIRED }
  }

  const raw = JSON.stringify(doc)
  const rawDigest = await sha256Hex(raw)

  return {
    ok: true,
    vc: {
      format: 'ldp_vc',
      issuerDid: issuerId,
      types: collectTypes(doc),
      claims: doc,
      issuedAt,
      expiresAt,
      isVerified: true,
      rawDigest,
      raw
    }
  }
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await sha256(new TextEncoder().encode(input))
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}
