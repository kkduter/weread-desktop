const status = document.querySelector('#status')
const retry = document.querySelector('#retry')
let pending = false
async function refresh() {
  const active = pending || await window.recovery.status()
  retry.disabled = active
  status.textContent = active ? '正在尝试连接…' : ''
}
for (const button of document.querySelectorAll('button')) {
  button.addEventListener('click', async () => {
    pending = true
    await refresh()
    try {
      await window.recovery.navigate(button.id)
    } finally {
      pending = false
      await refresh()
    }
  })
}
setInterval(refresh, 750)
