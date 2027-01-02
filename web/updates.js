import { e, clock } from './ui.js'

const releases = 'https://github.com/ChungRyeung/DayDream/releases/tag/v'
export async function showUpdates({ get, post, dialog, modal, toast, localOnly }) {
  const en = document.documentElement.lang === 'en'
  const t = (kr, eng) => (en ? eng : kr)
  const restricted = () => (typeof localOnly === 'function' ? localOnly() : localOnly)
  const health = await get('/health')
  const native=health.engine==='M9'
  const diagnosis=native?'.\\DayDream.exe doctor':'.\\install-daydream.cmd --check'
  const head = en
    ? `<article class="card"><b>DayDream · Windows x64</b><p>Running v${e(health.version)}</p>
    <p class="note">Run <code>${diagnosis}</code> in the extracted folder to check prerequisites.</p></article>`
    : `<article class="card"><b>DayDream · Windows x64</b><p>실행 중인 버전 v${e(health.version)}</p>
    <p class="note">설치 자료 확인은 압축을 푼 폴더에서 <code>${diagnosis}</code>로 진행하세요.</p></article>`
  const denied = t(
    '로컬 전용 작업에서는 외부 버전 조회를 사용할 수 없습니다.',
    'External update checks are disabled for local-only work.',
  )
  if (restricted()) return dialog(t('버전 정보', 'Version'), head + '<p>' + denied + '</p>')
  const help = `<p>공식 릴리스에서 <code>web-windows-x64.zip</code>으로 끝나는 웹판과 해당 SHA-256 파일을 받아 확인하세요. 진행 중인 작업을 마치고 기존 폴더에서 <code>.\\daydream.cmd down</code>으로 서비스를 종료하세요. 새 폴더에 압축을 풀고 <code>install-daydream.cmd --check</code>로 준비 상태를 확인하세요.</p>`
  const check = t('업데이트 확인', 'Check for updates')
  dialog(
    check,
    head +
      (en
        ? '<p>Check the latest stable release using the public GitHub API. GitHub receives standard network information. Project files, accounts and credentials stay on this PC.</p><p class="note">Results are cached in memory for 10 minutes. Downloads and installation are manual.</p>'
        : '<p>버튼을 누르면 PC에서 GitHub 공개 API로 이 프로젝트의 최신 정식 버전을 조회합니다. 표준 네트워크 정보가 전송됩니다. 작업 파일, 계정 정보, 인증 키는 보내지 않습니다.</p>' +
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
            : t('최신 정식 버전입니다', 'You have the latest release')
      if (reply.status === 'available') toast('DayDream v' + reply.latest + t(' 업데이트 가능', ' available'))
      const steps = native?t(
        '<p>Windows ZIP과 SHA-256 파일을 받아 체크섬을 확인하세요. 작업 완료 후 <code>.\\DayDream.exe down</code>으로 데몬을 종료하세요. 새 폴더에 압축을 풀고 <code>.\\DayDream.exe doctor</code>로 점검한 뒤 작업실을 여세요.</p>',
        '<p>Verify the Windows ZIP against the SHA-256 file. Finish active work and stop the daemon with <code>.\\DayDream.exe down</code>. Extract to a new folder and run <code>.\\DayDream.exe doctor</code> before opening the workbench.</p>',
      ):t(
        help,
        '<p>Verify the file ending in <code>web-windows-x64.zip</code> against its SHA-256 file. Finish your work and run <code>.\\daydream.cmd down</code> in the previous folder. Extract to a new folder and run <code>install-daydream.cmd --check</code> to check prerequisites.</p>',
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
