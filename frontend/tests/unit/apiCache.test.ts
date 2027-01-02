import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  API_CACHE_MAX_ENTRIES,
  API_CACHE_TTL_MS,
  API_TIMEOUT_MS,
  ApiError,
  apiCacheSize,
  apiGet,
  clearApiCache
} from '../../src/api/client'

/** 造一个最小可用的假 Response（只要 apiGet 用到的 ok / status / headers.get / text） */
function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  const status = init.status ?? 200
  const headers = init.headers ?? {}
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body)
  } as unknown as Response
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  clearApiCache()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  clearApiCache()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('apiGet 内存缓存（TTL 90s / 上限 120 / in-flight 去重 / 12s 超时）', () => {
  it('同键并发请求只发一次真实请求（in-flight 去重）', async () => {
    let resolveFetch: (value: Response) => void = () => {}
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
    )
    const first = apiGet<{ n: number }>('/api/feed', { provider: 'miyoushe' })
    const second = apiGet<{ n: number }>('/api/feed', { provider: 'miyoushe' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    resolveFetch(jsonResponse({ n: 1 }))
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual({ n: 1 })
    expect(b).toEqual({ n: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('TTL 内命中缓存不再请求，过期后重新请求', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'))
    fetchMock.mockImplementation(async () => jsonResponse({ n: 1 }))
    await expect(apiGet('/api/feed', { provider: 'miyoushe' })).resolves.toEqual({ n: 1 })
    await expect(apiGet('/api/feed', { provider: 'miyoushe' })).resolves.toEqual({ n: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(API_CACHE_TTL_MS - 1)
    await apiGet('/api/feed', { provider: 'miyoushe' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2)
    fetchMock.mockImplementation(async () => jsonResponse({ n: 2 }))
    await expect(apiGet('/api/feed', { provider: 'miyoushe' })).resolves.toEqual({ n: 2 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('缓存上限 120 条，超出按 LRU 淘汰最久未用的那条', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ ok: true }))
    for (let i = 0; i < API_CACHE_MAX_ENTRIES; i += 1) {
      await apiGet('/api/feed', { cursor: `c${i}` })
    }
    expect(apiCacheSize()).toBe(API_CACHE_MAX_ENTRIES)
    expect(fetchMock).toHaveBeenCalledTimes(API_CACHE_MAX_ENTRIES)

    // 重新读一次 c0：命中缓存并把它提到队尾（最近使用）
    await apiGet('/api/feed', { cursor: 'c0' })
    expect(fetchMock).toHaveBeenCalledTimes(API_CACHE_MAX_ENTRIES)

    // 再多一条 → 被淘汰的应是最久未用的 c1，而不是刚读过的 c0
    await apiGet('/api/feed', { cursor: 'c-new' })
    expect(apiCacheSize()).toBe(API_CACHE_MAX_ENTRIES)
    const calls = fetchMock.mock.calls.length
    await apiGet('/api/feed', { cursor: 'c0' })
    expect(fetchMock.mock.calls.length).toBe(calls)
    await apiGet('/api/feed', { cursor: 'c1' })
    expect(fetchMock.mock.calls.length).toBe(calls + 1)
  })

  it('超过 12s 未完成 → 归一成 ApiError(timeout)，且不写缓存', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'))
    fetchMock.mockImplementation(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          })
        })
    )
    const pending = apiGet('/api/feed', { provider: 'miyoushe' }).then(
      () => {
        throw new Error('应当超时失败')
      },
      (error: unknown) => error
    )
    await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 1)
    const error = await pending
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ code: 'timeout', status: 0 })
    expect(apiCacheSize()).toBe(0)
  })

  it('单个调用方 abort 只影响自己，同键其他调用方仍拿到结果', async () => {
    let resolveFetch: (value: Response) => void = () => {}
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
    )
    const controller = new AbortController()
    const first = apiGet('/api/feed', { provider: 'miyoushe' }, { signal: controller.signal })
    const second = apiGet('/api/feed', { provider: 'miyoushe' })
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    resolveFetch(jsonResponse({ ok: 2 }))
    await expect(second).resolves.toEqual({ ok: 2 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('所有调用方都取消时才取消底层请求', async () => {
    let capturedSignal: AbortSignal | undefined
    fetchMock.mockImplementation((_url: string, init?: { signal?: AbortSignal }) => {
      capturedSignal = init?.signal ?? undefined
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'))
        })
      })
    })
    const controller = new AbortController()
    const pending = apiGet('/api/feed', { provider: 'miyoushe' }, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('失败响应不写缓存：重试会真的重新发请求', async () => {
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse({ detail: '上游炸了', code: 'upstream_error' }, { status: 502 })
    )
    await expect(apiGet('/api/feed', { provider: 'miyoushe' })).rejects.toBeInstanceOf(ApiError)
    expect(apiCacheSize()).toBe(0)

    fetchMock.mockImplementationOnce(async () => jsonResponse({ ok: true }))
    await expect(apiGet('/api/feed', { provider: 'miyoushe' })).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('错误码与 X-Request-ID 读取语义不变', async () => {
    fetchMock.mockImplementationOnce(async () =>
      jsonResponse(
        { detail: '限流了', code: 'rate_limited', request_id: 'body-id' },
        { status: 429, headers: { 'retry-after': '7', 'x-request-id': 'header-id' } }
      )
    )
    const error = await apiGet('/api/feed', {}).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      message: '限流了',
      status: 429,
      code: 'rate_limited',
      requestId: 'body-id',
      retryAfter: 7
    })
  })

  it('refresh=1 跳过读缓存，但新结果写回缓存；缓存键不含 refresh', async () => {
    fetchMock.mockImplementationOnce(async () => jsonResponse({ n: 1 }))
    fetchMock.mockImplementationOnce(async () => jsonResponse({ n: 2 }))
    await expect(apiGet('/api/feed', { provider: 'miyoushe' })).resolves.toEqual({ n: 1 })
    await expect(apiGet('/api/feed', { provider: 'miyoushe', refresh: 1 })).resolves.toEqual({ n: 2 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 之后不带 refresh 的读取命中刚写回的缓存
    await expect(apiGet('/api/feed', { provider: 'miyoushe' })).resolves.toEqual({ n: 2 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(apiCacheSize()).toBe(1)
  })

  it('/api/health 不进缓存（探活必须实时）', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ status: 'ok' }))
    await apiGet('/api/health')
    await apiGet('/api/health')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(apiCacheSize()).toBe(0)
  })

  it('cache: false 时既不读也不写缓存', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ ok: true }))
    await apiGet('/api/feed', { provider: 'miyoushe' }, { cache: false })
    await apiGet('/api/feed', { provider: 'miyoushe' }, { cache: false })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(apiCacheSize()).toBe(0)
  })
})
