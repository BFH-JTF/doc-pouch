import { createApp } from 'vue'
import App from './App.vue'
import 'vuetify/styles'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import {VTreeview} from 'vuetify/components'
import '@mdi/font/css/materialdesignicons.css'

// The backend injects the per-request CSP nonce of this document as
// <meta name="csp-nonce"> (see NetworkManager's sendVueIndex). Vuetify
// injects its theme stylesheet at runtime as an inline <style> element, and
// the CSP (style-src 'self' 'nonce-…') only accepts such an element when it
// carries the document's nonce. Handing the nonce to Vuetify via its
// cspNonce option makes it stamp that attribute onto every tag it injects;
// without it the theme stylesheet is blocked and the UI loses all colours.
// When no meta tag is present (e.g. the standalone dev server), the nonce is
// undefined and Vuetify behaves exactly as before the CSP existed.
const cspNonce = document.querySelector('meta[name="csp-nonce"]')?.getAttribute('content') || undefined

const vuetify = createVuetify({
  components: {
    ...components,
    VTreeview
  },

  directives,
  theme: {
    defaultTheme: 'light',
    cspNonce
  }
})

const app = createApp(App)
app.use(vuetify)
app.mount('#app')
