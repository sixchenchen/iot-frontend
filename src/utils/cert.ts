import type { DeviceCertStatus } from '@/types/device'

/**
 * ============================================================================
 * 设备证书（CSR 签发）前端工具
 * ============================================================================
 * 前端职责边界：
 *   - 只读取 CSR 文本（crt/私钥永不接触），提交给后端 CA 签发；
 *   - 只校验「是不是 PEM CSR」，签名与 CN=MAC 的一致性由后端校验；
 *   - 下载文件名统一用设备 MAC，方便硬件工程师对应烧录。
 * ============================================================================
 */

/** CSR 文本上限：真实 CSR 约 1-2KB，这里放宽到 64KB 防御异常文件。 */
const MAX_CSR_BYTES = 64 * 1024

/** 证书状态文案（后端 DeviceCertStatus）。 */
export const CERT_STATUS_LABELS: Record<DeviceCertStatus, string> = {
  PENDING_CERT: '待签发',
  CERT_ISSUED: '已签发',
  REVOKED: '已吊销',
}

/** 证书状态对应的 el-tag 类型。 */
export const CERT_STATUS_TAG_TYPES: Record<DeviceCertStatus, 'warning' | 'success' | 'danger'> = {
  PENDING_CERT: 'warning',
  CERT_ISSUED: 'success',
  REVOKED: 'danger',
}

/**
 * 读取 CSR 文件为文本。
 * 必须用 readAsText（readAsDataURL 会得到 Base64，后端无法解析）。
 */
export function readCsrFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_CSR_BYTES) {
      reject(new Error('CSR 文件过大（应为 64KB 以内的纯文本）'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : ''
      resolve(normalizeCsrPem(text))
    }
    reader.onerror = () => reject(new Error('CSR 文件读取失败，请重新选择'))
    reader.readAsText(file)
  })
}

/**
 * 规范化 CSR 文本：去掉 BOM 与首尾空白，统一换行为 \n。
 * 仅做传输层整理，不修改 PEM 正文，避免破坏后端签名校验。
 */
export function normalizeCsrPem(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
}

/** 是否为合法的 PEM CSR 文本（前端只做结构判断，签名由后端校验）。 */
export function isCsrPem(text: string): boolean {
  return (
    text.includes('-----BEGIN CERTIFICATE REQUEST-----') &&
    text.includes('-----END CERTIFICATE REQUEST-----')
  )
}

/** 下载文件名：设备 MAC + .crt，如 B4BFE90CDBA1.crt。 */
export function certFileName(mac: string): string {
  const safeMac = mac.replace(/[^0-9A-Za-z]/g, '').toUpperCase() || 'device'
  return `${safeMac}.crt`
}
