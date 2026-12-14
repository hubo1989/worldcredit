import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { decryptLegacyPdf } from '../email-core/pdf-legacy'
import {
  decryptPDF,
  extractPasswordHint,
  isExtractedPdfTextUsable,
  prepareStatementPdf,
  reconstructPdfPageText,
} from '../email-core/pdf'
import { binaries, ingestStatementEmail } from '../email-core/ingest'
import type { RawAttachment } from '../email-core/types'
import { decryptVaultPassword, encryptVaultPassword } from '../email-core/vault-crypto'
import { parseMultimodalStatement } from '../email-core/multimodal'
import { createOpportunityDb, autoVerifyTestUsers } from './helpers/sqlite-d1'

const password = 'fixture-7491'
const secret = 'test-only-vault-secret'
const config = { baseURL: 'https://example.test/v1', apiKey: 'test-key', model: 'test-model' }
const sampleText = 'Statement date 2026-10-16, Account Ending 7491, Total amount due 1234.56 USD, payment due 2026-11-10.'

function encryptedFixture(algorithm: string) {
  // Synthetic PDF generated with pdf-lib and encrypted with pypdf.
  return new Uint8Array(readFileSync(new URL(
    `../../email-worker/__tests__/fixtures/statement-${algorithm}.pdf`, import.meta.url,
  )))
}

afterEach(() => vi.unstubAllGlobals())

describe('PDF preparation', () => {
  it('extracts the first six pages and the last page without consuming the source bytes', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    for (let index = 0; index < 9; index++) {
      doc.addPage().drawText(`Marker_${index} ${sampleText}`, { font, x: 10, y: 600, size: 9 })
    }
    const bytes = await doc.save()
    const prepared = await prepareStatementPdf(bytes, { userId: 'u' })
    expect(prepared).toMatchObject({ status: 'ready', visionBytes: null })
    if (prepared.status !== 'ready') throw new Error('PDF was not ready')
    expect(prepared.text).toContain('Marker_5')
    expect(prepared.text).toContain('Marker_8')
    expect(prepared.text).not.toMatch(/Marker_[67]/)
    expect(bytes.byteLength).toBeGreaterThan(0)
    expect(isExtractedPdfTextUsable('\uFFFD'.repeat(100) + '1234')).toBe(false)
  })

  it.each(['rc4-128', 'aes-128', 'aes-256'])('validates and unlocks a %s statement', async algorithm => {
    const bytes = encryptedFixture(algorithm)
    expect(await decryptPDF(bytes, 'wrong')).toEqual({ ok: false, reason: 'wrong_password' })
    const unlocked = await decryptPDF(bytes, password)
    expect(unlocked.ok).toBe(true)
    if (!unlocked.ok) throw new Error('fixture failed to unlock')
    expect((await PDFDocument.load(unlocked.bytes)).isEncrypted).toBe(false)
    expect(await prepareStatementPdf(bytes, { userId: 'u' })).toEqual({ status: 'needs_password', suggestedHint: null })
    expect(await prepareStatementPdf(bytes, { userId: 'u', adhocPassword: password })).toMatchObject({
      status: 'ready', text: expect.stringContaining('1234.56 USD'), visionBytes: null,
    })
  })

  it('validates the AES-128 revision 4 password in the legacy fallback itself', async () => {
    const bytes = encryptedFixture('aes-128')
    expect(await decryptLegacyPdf(bytes, 'wrong')).toEqual({ ok: false, reason: 'wrong_password' })
    const unlocked = await decryptLegacyPdf(bytes, password)
    expect(unlocked.ok).toBe(true)
    if (!unlocked.ok) throw new Error('legacy fixture failed to unlock')
    expect((await PDFDocument.load(unlocked.bytes)).isEncrypted).toBe(false)
  })

  it('limits the dictionary to eight scoped entries and counts only the match', async () => {
    const db = createOpportunityDb()
    autoVerifyTestUsers(db);
    try {
      db.exec(`INSERT INTO users (id, email, password_hash) VALUES ('u', 'u@example.test', 'x'), ('v', 'v@example.test', 'x');
        INSERT INTO card_holders (id, created_by, managed_by, name) VALUES ('h', 'u', 'u', 'Holder')`)
      const salt = await encryptVaultPassword(password, secret, 'u')
      const anotherUser = await encryptVaultPassword(password, secret, 'v')
      db.exec(`INSERT INTO statement_password_vault (id, user_id, label, holder_id, bank_keyword, password_ciphertext)
        VALUES ('foreign', 'v', 'foreign', NULL, NULL, '${anotherUser}'),
          ('winner', 'u', 'holder only', 'h', 'chase', '${salt}')`)
      db.exec(`INSERT INTO statement_password_vault (id, user_id, label, password_ciphertext, created_at)
        VALUES ('ninth', 'u', 'excluded by limit', '${salt}', '2099-01-01')`)
      for (let i = 0; i < 8; i++) {
        const ciphertext = await encryptVaultPassword('wrong-' + i, secret, 'u')
        await db.prepare(
          "INSERT INTO statement_password_vault (id, user_id, label, password_ciphertext) VALUES (?, 'u', 'test', ?)",
        ).bind(`wrong-${i}`, ciphertext).run()
      }
      const options = { db: db as unknown as D1Database, userId: 'u', secret, context: 'Chase monthly statement' }
      expect(await prepareStatementPdf(encryptedFixture('aes-128'), options)).toMatchObject({ status: 'needs_password' })
      expect(await prepareStatementPdf(encryptedFixture('aes-128'), { ...options, holderId: 'h' })).toMatchObject({ status: 'ready' })
      expect(db.raw.prepare('SELECT id, use_count FROM statement_password_vault WHERE use_count > 0').all())
        .toEqual([{ id: 'winner', use_count: 1 }])
    } finally {
      db.close()
    }
  })

  it('crops a large textless PDF and sends it as a file without passing the password', async () => {
    const doc = await PDFDocument.create()
    for (let index = 0; index < 8; index++) doc.addPage()
    const source = await doc.save({ useObjectStreams: false })
    // Insert a large legal PDF comment before %%EOF, keeping the original xref offsets.
    const eof = source.length - '%%EOF'.length
    const large = new Uint8Array(source.length + 4 * 1024 * 1024)
    large.set(source.subarray(0, eof))
    const filler = new TextEncoder().encode('% statement scan padding\n'.repeat(161_320))
    for (let offset = eof; offset < large.length - 5; offset += filler.length) {
      large.set(filler.subarray(0, Math.min(filler.length, large.length - 5 - offset)), offset)
    }
    large[large.length - 6] = 10
    large.set(source.subarray(eof), large.length - 5)
    const model = vi.fn(async (_url: string, init?: RequestInit) => {
      const request = String(init?.body)
      expect(request).not.toContain(password)
      const part = JSON.parse(request).messages[1].content[1]
      expect(part.type).toBe('file')
      const vision = await PDFDocument.load(Buffer.from(part.file.file_data.split(',')[1], 'base64'))
      expect(vision.getPageCount()).toBe(5)
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        is_bill: true, email_kind: 'statement', statements: [{ currency: 'CNY', bill_amount: 300 }, { currency: 'USD', bill_amount: 15 }],
      }) } }] })
    })
    vi.stubGlobal('fetch', model)
    const outcome = await parseMultimodalStatement({
      config, userId: 'u', pdf: { bytes: large, contentType: 'application/pdf' }, adhocPassword: password,
    })
    expect(outcome).toMatchObject({
      status: 'ready', envelope: { statements: [{ currency: 'CNY', bill_amount: 300 }, { currency: 'USD', bill_amount: 15 }] },
    })
    expect(model).toHaveBeenCalledOnce()
  })

  it('passes representable screenshots as image messages', async () => {
    const model = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).messages[1].content[1]).toMatchObject({
        type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) },
      })
      return Response.json({ choices: [{ message: { content: '{"is_bill":false}' } }] })
    })
    vi.stubGlobal('fetch', model)
    const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jgLsAAAAASUVORK5CYII=', 'base64'))
    expect(await parseMultimodalStatement({
      config, userId: 'u', images: [{ bytes: png, contentType: 'image/png' }],
    })).toMatchObject({ status: 'ready', envelope: { is_bill: false } })
    expect(model).toHaveBeenCalledOnce()
  })

  it('reconstructs table rows and columns from PDF coordinates', async () => {
    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    const page = doc.addPage([600, 800])
    // Draw rows out of order to verify Y-descending / X-ascending clustering.
    page.drawText('Minimum Payment', { font, x: 40, y: 660, size: 10 })
    page.drawText('25.00 USD', { font, x: 260, y: 660, size: 10 })
    page.drawText('Currency', { font, x: 40, y: 700, size: 10 })
    page.drawText('Total Amount Due', { font, x: 260, y: 700, size: 10 })
    page.drawText('Due Date 2026-11-10', { font, x: 420, y: 700, size: 10 })
    page.drawText('USD Statement', { font, x: 40, y: 680, size: 10 })
    page.drawText('1,234.56 USD', { font, x: 260, y: 680, size: 10 })
    const prepared = await prepareStatementPdf(await doc.save(), { userId: 'u' })
    expect(prepared).toMatchObject({ status: 'ready', visionBytes: null })
    if (prepared.status !== 'ready') throw new Error('PDF was not ready')
    const lines = (prepared.text ?? '').split('\n')
    expect(lines[0]).toBe('Currency | Total Amount Due | Due Date 2026-11-10')
    expect(lines[1]).toBe('USD Statement | 1,234.56 USD')
    expect(lines[2]).toBe('Minimum Payment | 25.00 USD')

    // Fallback when transform is absent
    expect(reconstructPdfPageText([{ str: 'Hello', hasEOL: false }, { str: 'World', hasEOL: true }])).toBe('Hello World')
  })

  it('falls back to Vision when PDF only contains footer/copyright/hotline text', async () => {
    const footerOnly = 'Page 1 of 3 | © 2026 Example Bank Ltd. All rights reserved. Customer Service Hotline: 400-820-5555.'
    expect(isExtractedPdfTextUsable(footerOnly)).toBe(false)
    expect(isExtractedPdfTextUsable('如需咨询信用卡账单请致电客服热线 400-820-5555，版权所有。Page 1 of 2')).toBe(false)

    const doc = await PDFDocument.create()
    const font = await doc.embedFont(StandardFonts.Helvetica)
    doc.addPage().drawText(footerOnly, { font, x: 20, y: 30, size: 9 })
    const prepared = await prepareStatementPdf(await doc.save(), { userId: 'u' })
    expect(prepared.status).toBe('ready')
    if (prepared.status !== 'ready') throw new Error('PDF was not ready')
    expect(prepared.text).toBeNull()
    expect(prepared.visionBytes).toBeInstanceOf(Uint8Array)
  })

  it('extracts password hint from email body before falling back to bank defaults', async () => {
    const hintText = '尊敬的客户：\n温馨提示：附件PDF打开密码为您身份证号码后6位。\n祝您生活愉快。'
    expect(extractPasswordHint(hintText)).toBe('温馨提示：附件PDF打开密码为您身份证号码后6位')
    expect(extractPasswordHint('Your PDF password is the last 6 digits of your ID number.')).toBe(
      'Your PDF password is the last 6 digits of your ID number.',
    )
    expect(extractPasswordHint('Your PDF statement is attached.')).toBeNull()

    const encrypted = encryptedFixture('aes-128')
    expect(await prepareStatementPdf(encrypted, { userId: 'u', context: hintText })).toEqual({
      status: 'needs_password',
      suggestedHint: '温馨提示：附件PDF打开密码为您身份证号码后6位',
    })
    expect(await prepareStatementPdf(encrypted, { userId: 'u', context: 'From: hsbc\nYour PDF statement is attached.' })).toEqual({
      status: 'needs_password',
      suggestedHint: '请查看银行邮件中的月结单密码说明',
    })
  })

  it('includes large inline statement images when body lacks numbers and excludes small logos or >3 banners', async () => {
    const makePng = (size: number): Uint8Array => {
      const bytes = new Uint8Array(size)
      bytes.set([137, 80, 78, 71, 13, 10, 26, 10])
      return bytes
    }
    const smallLogo: RawAttachment = {
      filename: 'logo.png', contentType: 'image/png', bytes: makePng(4 * 1024), disposition: 'inline', contentId: '<logo>',
    }
    const bigStmt1: RawAttachment = {
      filename: 'stmt1.png', contentType: 'image/png', bytes: makePng(20 * 1024), disposition: 'inline', contentId: '<s1>',
    }
    const bigStmt2: RawAttachment = {
      filename: 'stmt2.png', contentType: 'image/png', bytes: makePng(25 * 1024), disposition: 'inline', contentId: '<s2>',
    }
    const bigStmt3: RawAttachment = {
      filename: 'stmt3.png', contentType: 'image/png', bytes: makePng(30 * 1024), disposition: 'inline', contentId: '<s3>',
    }
    const bigStmt4: RawAttachment = {
      filename: 'banner.png', contentType: 'image/png', bytes: makePng(16 * 1024), disposition: 'inline', contentId: '<b4>',
    }

    expect(binaries([smallLogo, bigStmt1], '请查收您的本月电子账单，详情见下方图片。')).toEqual([bigStmt1])
    expect(binaries([smallLogo, bigStmt1], '本期应还 1234.56 CNY')).toEqual([])
    expect(binaries([bigStmt1, bigStmt2, bigStmt3, bigStmt4], '')).toEqual([bigStmt1, bigStmt2, bigStmt3])

    const db = createOpportunityDb()
    autoVerifyTestUsers(db);
    try {
      db.exec("INSERT INTO users (id, email, password_hash) VALUES ('u', 'u@example.test', 'x')")
      db.exec("INSERT INTO system_settings (key, value) VALUES ('ai_api_key', 'test-api-key')")
      const model = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const parts = body.messages[1].content as Array<{ type: string; image_url?: { url: string } }>
        expect(parts.filter(p => p.type === 'image_url')).toHaveLength(1)
        return Response.json({
          choices: [{
            message: {
              content: JSON.stringify({
                is_bill: true,
                email_kind: 'statement',
                statements: [{ currency: 'CNY', bill_amount: 888.5, card_last4: '9999', confidence: 0.92 }],
              }),
            },
          }],
        })
      })
      vi.stubGlobal('fetch', model)
      const outcome = await ingestStatementEmail({
        db: db as unknown as D1Database,
        userId: 'u',
        deliveryId: 'inline-image-test',
        top: {
          headers: {
            from: 'bill@bank.example', to: 'u@example.test', subject: '月结单', date: '2026-11-01',
            charset: 'utf-8', contentType: 'multipart/related', encoding: '7bit',
          },
          text: '请查收您的本月账单图片。',
          attachments: [smallLogo, bigStmt1],
        },
      })
      expect(model).toHaveBeenCalledOnce()
      expect(outcome.draftIds).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('injects [Email Metadata] for text statements and [Email Metadata] + [Email Body Summary] for PDF statements', async () => {
    const requests: Array<{ content: unknown }> = []
    const model = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      requests.push({ content: body.messages[1].content })
      return Response.json({
        choices: [{
          message: {
            content: JSON.stringify({
              is_bill: true,
              email_kind: 'statement',
              statements: [{ currency: 'USD', bill_amount: 420.5 }],
            }),
          },
        }],
      })
    })
    vi.stubGlobal('fetch', model)

    await parseMultimodalStatement({
      config,
      userId: 'u',
      fromEmail: 'alerts@bank.example',
      subject: 'Your November Statement',
      date: '2026-11-05T08:00:00Z',
      attachmentNames: ['nov.txt'],
      text: 'Statement Balance: USD 420.50\nDue Date: 2026-11-28',
    })

    const textPayload = String(requests[0].content)
    expect(textPayload).toContain('[Email Metadata]')
    expect(textPayload).toContain('From: alerts@bank.example')
    expect(textPayload).toContain('Subject: Your November Statement')
    expect(textPayload).toContain('Date: 2026-11-05T08:00:00Z')
    expect(textPayload).toContain('Attachments: nov.txt')
    expect(textPayload).toContain('[Email Body]')
    expect(textPayload).toContain('Statement Balance: USD 420.50')

    const doc = await PDFDocument.create()
    for (let i = 0; i < 5; i++) doc.addPage()
    const pdfBytes = await doc.save()
    const longEmailBody = [
      'Cardholder: Hubo, Card ending 7491',
      ...Array.from({ length: 80 }, () => 'General disclaimer text without numbers.'),
      'Password hint: last 6 digits of ID.',
    ].join('\n')
    expect(longEmailBody.length).toBeGreaterThan(2500)

    await parseMultimodalStatement({
      config,
      userId: 'u',
      fromEmail: 'pdf@bank.example',
      subject: 'PDF Statement',
      date: '2026-11-06T09:00:00Z',
      text: longEmailBody,
      pdf: { bytes: pdfBytes, contentType: 'application/pdf', filename: 'statement-2026-11.pdf' },
    })

    const visionContent = requests[1].content as Array<{ type: string; text?: string; file?: { filename: string } }>
    expect(visionContent[0].type).toBe('text')
    expect(visionContent[0].text).toContain('[Email Metadata]')
    expect(visionContent[0].text).toContain('From: pdf@bank.example')
    expect(visionContent[0].text).toContain('Attachments: statement-2026-11.pdf')
    expect(visionContent[0].text).toContain('[Email Body Summary]')
    expect(visionContent[0].text).toContain('Cardholder: Hubo, Card ending 7491')
    expect(visionContent[0].text).toContain('Password hint: last 6 digits of ID.')
    expect(visionContent[0].text!.length).toBeLessThan(2600)
    expect(visionContent[1].file?.filename).toBe('statement-2026-11.pdf')
  })
})

it('encrypts with fresh IVs and rejects tampering, the wrong user and the wrong secret', async () => {
  const ciphertext = await encryptVaultPassword(password, secret, 'u')
  expect(ciphertext).toMatch(/^v1:[A-Za-z0-9_-]+$/)
  expect(ciphertext).not.toContain(password)
  expect(await encryptVaultPassword(password, secret, 'u')).not.toBe(ciphertext)
  await expect(decryptVaultPassword(ciphertext, secret, 'u')).resolves.toBe(password)
  await expect(decryptVaultPassword(ciphertext, secret, 'v')).rejects.toThrow()
  await expect(decryptVaultPassword(ciphertext, 'wrong', 'u')).rejects.toThrow()
  const tampered = ciphertext.slice(0, 8) + (ciphertext[8] === 'A' ? 'B' : 'A') + ciphertext.slice(9)
  await expect(decryptVaultPassword(tampered, secret, 'u')).rejects.toThrow()
})
