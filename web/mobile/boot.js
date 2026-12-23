// Remove the single-use invitation before loading any application code.
;(() => {
  const token = new URLSearchParams(location.hash.slice(1)).get('pair')
  if (location.hash || location.search) history.replaceState(null, '', '/')
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      import('./app.js')
        .then(({ start }) => start(token))
        .catch(() => {
          const message = document.querySelector('#loading')
          if (message) message.textContent = '화면을 열 수 없습니다. 연결을 확인한 뒤 새로고침하세요.'
        })
    },
    { once: true },
  )
})()
