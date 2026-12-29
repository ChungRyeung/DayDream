import { e, clock } from './ui.js'

const releases = 'https://github.com/ChungRyeung/DayDream/releases/tag/v'
export async function showUpdates({ get, post, dialog, modal, toast, localOnly }) {
  const en = document.documentElement.lang === 'en'
  const t = (kr, eng) => (en ? eng : kr)
  const restricted = () => (typeof localOnly === 'function' ? localOnly() : localOnly)
  const health = await get('/health')
  const head = en
    ? `<article class="card"><b>DayDream Web · Windows x64</b><p>Running v${e(health.version)}</p>
    <p class="note">Run <code>.\\install-daydream.cmd --check</code> in the extracted folder to check prerequisites.</p></article>`
    : `<article class="card"><b>DayDream Web · Windows x64</b><p>실행 중인 버전 v${e(health.version)}</p>
    <p class="note">설치 자료 확인은 압축을 푼 폴더에서 <code>.\\install-daydream.cmd --check</code>로 진행하세요.</p></article>`
  const denied = t(
    '로컬 전용 작업에서는 외부 버전 조회를 사용할 수 없습니다.',
    'External update checks are disabled for local-only work.',
  )
  if (restricted()) return dialog(t('버전 정보', 'Version'), head + '<p>' + denied + '</p>')
  const help = `<p>새 버전이 있으면 공식 릴리스에서 Windows ZIP과 SHA-256 파일을 받으세요. 진행 중인 작업을 마치고 이전 버전에서 <code>.\\daydream.cmd down</code>으로 데몬을 종료한 뒤 새 ZIP을 풀고 <code>install-daydream.cmd</code>를 실행하세요.</p>`
  const check = t('업데이트 확인', 'Check for updates')
  dialog(
    check,
    head +
      (en
        ? '<p>Look up the pinned Web v1.0.0 release using the public GitHub API. GitHub receives standard network information. Project files, accounts and credentials stay on this PC.</p><p class="note">Results are cached in memory for 10 minutes. Downloads and installation are manual.</p>'
        : '<p>버튼을 누르면 PC에서 GitHub 공개 API로 웹판 v1.0.0 릴리스 정보를 조회합니다. 표준 네트워크 정보가 전송됩니다. 작업 파일, 계정 정보, 인증 키는 보내지 않습니다.</p>' +
          '<p class="note">응답은 10분 동안 메모리에서 재사용합니다. 자동 다운로드와 설치는 진행하지 않습니다.</p>') +
      '<span data-update-check></span>',
    t('GitHub에서 한 번 확인', 'Check GitHub once'),
    async () => {
      if (restricted()) throw Error(denied)
      const token = modal.querySelector('[data-update-check]')
      const reply = await post('/updates/check', { consent: 'github-latest-once', localOnly: false })
      if (!modal.open || !token?.isConnected || restricted()) return
      if (
        !['available', 'ahead', 'current'].includes(reply.status) ||
        typeof reply.latest !== 'string' ||
        !/^\d{1,7}\.\d{1,7}\.\d{1,7}$/.test(reply.latest)
      )
        return dialog(
          check,
          head +
            '<p class="ask">' +
            t(
              '최신 버전을 확인하지 못했습니다. 네트워크와 GitHub API 한도를 확인한 뒤 다시 시도하세요.',
              'Unable to check for updates. Check your connection and GitHub API limits, then try again.',
            ) +
            '</p>',
        )
      const title =
        reply.status === 'available'
          ? t('새 버전이 있습니다', 'Update available')
          : reply.status === 'ahead'
            ? t('현재 버전이 공개 릴리스보다 앞섭니다', 'This build is newer than the published release')
            : t('웹판 v1.0.0을 사용 중입니다', 'You are running Web v1.0.0')
      if (reply.status === 'available') toast('DayDream v' + reply.latest + t(' 업데이트 가능', ' available'))
      const steps = t(
        help,
        '<p>Download the Windows ZIP and SHA-256 file. Finish your work, stop the daemon with <code>.\\daydream.cmd down</code> in the previous folder, extract the new ZIP and run <code>install-daydream.cmd</code>.</p>',
      )
      dialog(
        title,
        head +
          `<p><a href="${releases}${reply.latest}" target="_blank" rel="noopener noreferrer">${t('공식 릴리스', 'Official release')} · v${e(reply.latest)} ↗</a></p>
        <p class="note">${en ? new Date(reply.at).toLocaleString('en') : e(clock(reply.at)) + ' 조회'}${reply.cached ? t(' · 이전 결과', ' · cached') : ''}</p>` +
          (reply.status === 'available' ? steps : ''),
      )
    },
  )
}
