import { beforeEach, describe, expect, it } from 'vitest'
import {
  FLAG_DEFAULTS,
  FLAGS_KEY,
  defaultFlags,
  flag,
  parseFlagsQuery,
  parseFlagsStorage,
  readFlags,
  resetFlagsCache
} from '../../src/lib/flags'

describe('feature flags', () => {
  beforeEach(() => {
    window.localStorage.clear()
    window.history.replaceState({}, '', '/')
    resetFlagsCache()
  })

  it('默认值以开关表为准：除 perfOverlay（诊断用，默认关闭）外全部开启', () => {
    const flags = readFlags()
    expect(Object.keys(flags).sort()).toEqual(Object.keys(FLAG_DEFAULTS).sort())
    expect(flags).toEqual(defaultFlags())
    expect(flags).toMatchObject({ windowedMasonry: true, morph: true, detailDrawer: true, perfOverlay: false })
    expect(flag('windowedMasonry')).toBe(true)
    expect(flag('perfOverlay')).toBe(false)
  })

  it('localStorage 的 cosgallery:flags 可关单个开关', () => {
    window.localStorage.setItem(FLAGS_KEY, JSON.stringify({ morph: false }))
    expect(readFlags().morph).toBe(false)
    expect(readFlags().windowedMasonry).toBe(true)
  })

  it('坏 JSON / 非布尔值 / 未知开关一律忽略', () => {
    window.localStorage.setItem(FLAGS_KEY, '{oops')
    expect(readFlags().morph).toBe(true)
    expect(parseFlagsStorage('{"morph": "no", "nope": true}')).toEqual({})
  })

  it('?flags= 优先级高于 localStorage', () => {
    window.localStorage.setItem(FLAGS_KEY, JSON.stringify({ morph: false }))
    window.history.replaceState({}, '', '/?flags=-windowedMasonry,morph=1')
    const flags = readFlags()
    expect(flags.windowedMasonry).toBe(false)
    expect(flags.morph).toBe(true)
  })

  it('none / all 与未知名 token', () => {
    expect(Object.values(parseFlagsQuery('none')).every((v) => v === false)).toBe(true)
    expect(Object.values(parseFlagsQuery('all')).every((v) => v === true)).toBe(true)
    expect(parseFlagsQuery('morph,unknown,-morph')).toEqual({ morph: false })
    expect(parseFlagsQuery('nope=1')).toEqual({})
  })
})
