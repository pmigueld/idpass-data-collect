/*
 * Licensed to the Association pour la cooperation numerique (ACN) under one
 * or more contributor license agreements. See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership. The ACN licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const MOBILE_ROOT = path.resolve(__dirname, '../..')

function extractInlineBootScript(html: string): string {
  const match = html.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/)
  if (!match) {
    throw new Error('Inline boot script not found in index.html')
  }
  return match[1]
}

describe('Android 10 (API 29) compatibility configuration', () => {
  it('targets chrome80 in vite.config.ts for both JS and CSS builds', () => {
    const viteConfig = fs.readFileSync(path.join(MOBILE_ROOT, 'vite.config.ts'), 'utf-8')
    expect(viteConfig).toMatch(/target:\s*['"]chrome80['"]/)
    expect(viteConfig).toMatch(/cssTarget:\s*['"]chrome80['"]/)
  })

  it('configures AndroidManifest.xml for Android 10 scoped storage compatibility', () => {
    const manifest = fs.readFileSync(
      path.join(MOBILE_ROOT, 'android/app/src/main/AndroidManifest.xml'),
      'utf-8',
    )
    expect(manifest).toContain('android:requestLegacyExternalStorage="true"')
    expect(manifest).toMatch(
      /<uses-permission\s+android:name="android\.permission\.READ_EXTERNAL_STORAGE"\s+android:maxSdkVersion="32"\s*\/>/,
    )
  })

  it('includes external-files-path and external-cache-path in file_paths.xml', () => {
    const filePaths = fs.readFileSync(
      path.join(MOBILE_ROOT, 'android/app/src/main/res/xml/file_paths.xml'),
      'utf-8',
    )
    expect(filePaths).toContain('<external-files-path name="my_external_files" path="." />')
    expect(filePaths).toContain('<external-cache-path name="my_external_cache" path="." />')
  })

  describe('index.html WebView compatibility banner', () => {
    const originalCSS = globalThis.CSS

    beforeEach(() => {
      document.body.innerHTML = '<div id="app"></div>'
    })

    afterEach(() => {
      Object.defineProperty(globalThis, 'CSS', {
        value: originalCSS,
        configurable: true,
        writable: true,
      })
      document.body.innerHTML = ''
    })

    it('renders a dismissible banner when color-mix is not supported', () => {
      Object.defineProperty(globalThis, 'CSS', {
        value: { supports: () => false },
        configurable: true,
        writable: true,
      })

      const html = fs.readFileSync(path.join(MOBILE_ROOT, 'index.html'), 'utf-8')
      const script = extractInlineBootScript(html)
      // Execute the ES5 inline boot script in the jsdom window
      new Function(script)()

      const banner = document.getElementById('__webview_compat_banner')
      expect(banner).toBeTruthy()
      expect(banner?.textContent).toContain('Android System WebView')

      const dismissBtn = banner?.querySelector('button')
      expect(dismissBtn).toBeTruthy()
      dismissBtn?.click()
      expect(document.getElementById('__webview_compat_banner')).toBeNull()
    })

    it('does not render a banner when color-mix is supported', () => {
      Object.defineProperty(globalThis, 'CSS', {
        value: {
          supports: (prop: string, value: string) =>
            prop === 'color' && value.includes('color-mix'),
        },
        configurable: true,
        writable: true,
      })

      const html = fs.readFileSync(path.join(MOBILE_ROOT, 'index.html'), 'utf-8')
      const script = extractInlineBootScript(html)
      new Function(script)()

      expect(document.getElementById('__webview_compat_banner')).toBeNull()
    })
  })
})
