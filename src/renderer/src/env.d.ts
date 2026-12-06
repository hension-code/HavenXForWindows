/// <reference types="vite/client" />

import type { HavenApi } from '../../preload/index'

declare global {
  interface Window {
    havenApi: HavenApi
  }
}
