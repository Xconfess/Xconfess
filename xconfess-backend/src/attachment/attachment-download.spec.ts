import { describe, expect, it } from 'vitest';
import {
  DOWNLOAD_LINK_TTL_MS,
  contentDispositionFor,
  issueDownloadToken,
  safeContentType,
  verifyDownloadToken,
} from './attachment-download';

const NOW = Date.UTC(2026, 11, 1);
const ATT = '11111111-1111-4111-8111-111111111111';
const OWNER = 'anon-owner';

describe('download links (#2551)', () => {
  it('verifies a fresh link for its attachment and owner', () => {
    const { token } = issueDownloadToken(ATT, OWNER, NOW);
    expect(verifyDownloadToken(token, ATT, OWNER, NOW + 1000)).toBe(true);
  });

  it('expires after the link lifetime', () => {
    const { token, expiresAt } = issueDownloadToken(ATT, OWNER, NOW);
    expect(expiresAt.getTime()).toBe(NOW + DOWNLOAD_LINK_TTL_MS);
    expect(verifyDownloadToken(token, ATT, OWNER, NOW + DOWNLOAD_LINK_TTL_MS)).toBe(false);
  });

  it('is useless for another attachment, or for a caller who is no longer the owner', () => {
    const { token } = issueDownloadToken(ATT, OWNER, NOW);
    expect(verifyDownloadToken(token, '22222222-2222-4222-8222-222222222222', OWNER, NOW)).toBe(false);
    expect(verifyDownloadToken(token, ATT, 'someone-else', NOW)).toBe(false);
  });

  it('refuses a forged or altered token without throwing', () => {
    const { token } = issueDownloadToken(ATT, OWNER, NOW);
    const [body, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ a: ATT, o: 'attacker', e: NOW + 1e9 })).toString('base64url');
    expect(verifyDownloadToken(`${forged}.${sig}`, ATT, 'attacker', NOW)).toBe(false);
    expect(verifyDownloadToken(`${body}.AAAA`, ATT, OWNER, NOW)).toBe(false);
    expect(verifyDownloadToken(undefined, ATT, OWNER, NOW)).toBe(false);
    expect(verifyDownloadToken('garbage', ATT, OWNER, NOW)).toBe(false);
  });
});

describe('Content-Disposition (#2552)', () => {
  it('encodes a plain name', () => {
    expect(contentDispositionFor('report.pdf')).toBe(
      "attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf",
    );
  });

  it('removes CR and LF so a name cannot inject headers', () => {
    const header = contentDispositionFor('a.txt\r\nSet-Cookie: x=1');
    expect(header).not.toMatch(/[\r\n]/);
    expect(header.startsWith('attachment; filename="a.txtSet-Cookie')).toBe(true);
  });

  it('neutralises path traversal and quotes', () => {
    const header = contentDispositionFor('../../etc/passwd');
    expect(header).not.toContain('/');
    expect(header).not.toContain('..');
    expect(contentDispositionFor('say "hi".txt')).toContain('filename="say _hi_.txt"');
  });

  it('keeps Unicode in filename* and makes the plain name ASCII', () => {
    const header = contentDispositionFor('résumé 📄.pdf');
    expect(header).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%F0%9F%93%84.pdf");
    expect(header).toMatch(/filename="[\x20-\x7e]*"/);
  });

  it('falls back to a fixed name when nothing usable remains', () => {
    expect(contentDispositionFor('')).toContain('filename="download"');
    expect(contentDispositionFor('...')).toContain('filename="download"');
  });

  it('caps the length of the name', () => {
    expect(contentDispositionFor('a'.repeat(500))).toMatch(/filename="a{150}"/);
  });
});

describe('Content-Type (#2552)', () => {
  it('serves a well-formed stored type and nothing else', () => {
    expect(safeContentType('image/png')).toBe('image/png');
    expect(safeContentType('Application/PDF')).toBe('application/pdf');
    expect(safeContentType('text/html; charset=evil')).toBe('application/octet-stream');
    expect(safeContentType('../../x')).toBe('application/octet-stream');
    expect(safeContentType(null)).toBe('application/octet-stream');
  });
});
