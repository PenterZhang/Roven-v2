import fs from 'node:fs'
import path from 'node:path'

/**
 * Project Metadata Detector（P3）
 *
 * 从 package.json 和配置文件中提炼项目元数据
 * 输出精简摘要，不是原始 JSON
 *
 * 本地模型容易被噪声干扰，所以只提取关键信息：
 * Framework / UI / Style / State / Build
 */
export function detectProjectMetadata(rootPath: string): string | null {
  const parts: string[] = []

  // ─── 读取 package.json ──────────────────────────────
  let pkg: any = null
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(rootPath, 'package.json'), 'utf-8'))
  } catch {
    return null
  }

  const deps = { ...pkg.dependencies, ...pkg.devDependencies }

  // ─── Framework ──────────────────────────────────────
  if (deps['vue'] || deps['@vue/runtime-dom']) {
    const vueVersion = deps['vue'] || deps['@vue/runtime-dom']
    const isVue3 = vueVersion && /^[^~]?[3]/.test(vueVersion)
    parts.push(`Framework: Vue${isVue3 ? '3' : '2'}`)
  } else if (deps['react'] || deps['react-dom']) {
    parts.push(`Framework: React`)
  } else if (deps['svelte']) {
    parts.push(`Framework: Svelte`)
  } else if (deps['angular/core'] || deps['@angular/core']) {
    parts.push(`Framework: Angular`)
  }

  // ─── UI Library ─────────────────────────────────────
  if (deps['element-ui'] || deps['element-plus']) {
    const isPlus = !!deps['element-plus']
    parts.push(`UI: Element${isPlus ? ' Plus' : ''}`)
  } else if (deps['antd'] || deps['ant-design-vue']) {
    parts.push(`UI: Ant Design`)
  } else if (deps['@arco-design/web-vue'] || deps['@arco-design/web-react']) {
    parts.push(`UI: Arco Design`)
  } else if (deps['naive-ui']) {
    parts.push(`UI: Naive UI`)
  } else if (deps['vuetify']) {
    parts.push(`UI: Vuetify`)
  }

  // ─── Style ──────────────────────────────────────────
  if (deps['less'] || deps['less-loader']) {
    parts.push(`Style: Less`)
  } else if (deps['sass'] || deps['sass-loader'] || deps['node-sass'] || deps['dart-sass']) {
    parts.push(`Style: SCSS/Sass`)
  } else if (deps['stylus'] || deps['stylus-loader']) {
    parts.push(`Style: Stylus`)
  }

  // ─── State Management ──────────────────────────────
  if (deps['vuex'] || deps['@vuex']) {
    parts.push(`State: Vuex`)
  } else if (deps['pinia']) {
    parts.push(`State: Pinia`)
  } else if (deps['redux'] || deps['@reduxjs/toolkit']) {
    parts.push(`State: Redux`)
  } else if (deps['mobx']) {
    parts.push(`State: MobX`)
  } else if (deps['zustand']) {
    parts.push(`State: Zustand`)
  }

  // ─── Build Tool ─────────────────────────────────────
  if (deps['vite'] || fs.existsSync(path.join(rootPath, 'vite.config.ts')) || fs.existsSync(path.join(rootPath, 'vite.config.js'))) {
    parts.push(`Build: Vite`)
  } else if (fs.existsSync(path.join(rootPath, 'vue.config.js'))) {
    parts.push(`Build: Webpack (vue-cli)`)
  } else if (deps['webpack']) {
    parts.push(`Build: Webpack`)
  } else if (deps['esbuild']) {
    parts.push(`Build: esbuild`)
  }

  // ─── TypeScript ─────────────────────────────────────
  if (deps['typescript']) {
    parts.push(`Language: TypeScript`)
  }

  // ─── Router ─────────────────────────────────────────
  if (deps['vue-router']) {
    parts.push(`Router: vue-router`)
  } else if (deps['react-router-dom']) {
    parts.push(`Router: react-router`)
  }

  if (parts.length === 0) return null

  return `Project Metadata:\n${parts.join('\n')}`
}
