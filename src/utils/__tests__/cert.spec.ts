import { describe, expect, it } from 'vitest'
import { certFileName, isCsrPem, normalizeCsrPem, readCsrFile } from '@/utils/cert'

/** 设备证书工具：只做结构校验与传输层整理，签名/CN 一致性由后端负责。 */
const VALID_CSR = [
  '-----BEGIN CERTIFICATE REQUEST-----',
  'MIIBszCCAVsCAQAwTzELMAkGA1UEBhMCQ04xEjAQBgNVBAoMCUlvVFRlc3QxGDAW',
  '-----END CERTIFICATE REQUEST-----',
].join('\n')

describe('normalizeCsrPem', () => {
  it('去除 BOM、统一 CRLF 并裁剪首尾空白', () => {
    const raw = `\uFEFF${VALID_CSR.replace(/\n/g, '\r\n')}\n\n`

    const result = normalizeCsrPem(raw)

    expect(result.startsWith('-----BEGIN CERTIFICATE REQUEST-----')).toBe(true)
    expect(result.includes('\r')).toBe(false)
    expect(result.endsWith('-----END CERTIFICATE REQUEST-----')).toBe(true)
  })
})

describe('isCsrPem', () => {
  it('识别合法 PEM CSR', () => {
    expect(isCsrPem(VALID_CSR)).toBe(true)
  })

  it('拒绝普通文本与证书（非请求）', () => {
    expect(isCsrPem('hello world')).toBe(false)
    expect(
      isCsrPem('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'),
    ).toBe(false)
  })
})

describe('certFileName', () => {
  it('使用大写 MAC 作为文件名', () => {
    expect(certFileName('b4:bf:e9:0c:db:a1')).toBe('B4BFE90CDBA1.crt')
    expect(certFileName('b4bfe90cdba1')).toBe('B4BFE90CDBA1.crt')
  })

  it('MAC 为空时回退默认名，避免生成 .crt', () => {
    expect(certFileName('')).toBe('device.crt')
  })
})

describe('readCsrFile', () => {
  it('以文本方式读取并规范化', async () => {
    const file = new File([VALID_CSR], 'device.csr', { type: 'text/plain' })

    await expect(readCsrFile(file)).resolves.toBe(VALID_CSR)
  })

  it('超过 64KB 直接拒绝，不读取内容', async () => {
    const oversize = new File(['a'.repeat(70 * 1024)], 'big.csr', { type: 'text/plain' })

    await expect(readCsrFile(oversize)).rejects.toThrow('CSR 文件过大')
  })
})
