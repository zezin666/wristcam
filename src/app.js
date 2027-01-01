import app from '@system.app'

// Keep the current page selected without preventing the screen from sleeping.
async function keepPage(enable) {
  try {
    if (!app || typeof app.keepForeground !== 'function') {
      console.info('WristCam: keepForeground unavailable')
      return
    }
    const result = await app.keepForeground({ enable })
    if (result === false) console.info('WristCam: foreground request declined')
  } catch (error) {
    console.error('WristCam: keepForeground ' + String(error))
  }
}

export default {
  onCreate() {
    console.info('Application onCreate')
  },
  onShow() {
    return keepPage(true)
  },
  onHide() {
    // A screen-off transition must not release the foreground request.
  },
  onDestroy() {
    return keepPage(false)
  },
  onError() {
    console.log('Application onError')
  },
  onPageNotFound(params) {
    const { uri = '' } = params
    console.error('error uri', uri)
  }
}
