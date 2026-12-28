import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PreferencesPage from '../page'
import { items } from '@/app/_data/items'
import { chooseFirstItem, startSession, type AssessmentResult, type Posterior } from '@/lib/assessment'
import { useAppStore } from '@/store/appStore'
import { toast } from 'sonner'
import { at } from '@/__tests__/at'

vi.mock('../_hooks/useWyrImagePreload', () => ({
  useWyrImagePreload: vi.fn(),
}))

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
  },
}))

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) => (
    <a href={href} {...props}>{children}</a>
  ),
}))

vi.mock('next/image', () => ({
  default: ({ src, alt, ...props }: React.ImgHTMLAttributes<HTMLImageElement> & { src: string, alt: string }) => (
    React.createElement('img', { src, alt, ...props })
  ),
}))

vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  motion: {
    button: ({
      children,
      whileHover: _whileHover,
      whileTap: _whileTap,
      transition: _transition,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
      whileHover?: unknown
      whileTap?: unknown
      transition?: unknown
    }) => <button {...props}>{children}</button>,
    div: ({
      children,
      initial: _initial,
      animate: _animate,
      exit: _exit,
      transition: _transition,
      ...props
    }: React.HTMLAttributes<HTMLDivElement> & {
      initial?: unknown
      animate?: unknown
      exit?: unknown
      transition?: unknown
    }) => <div {...props}>{children}</div>,
    span: ({
      children,
      initial: _initial,
      animate: _animate,
      transition: _transition,
      ...props
    }: React.HTMLAttributes<HTMLSpanElement> & {
      initial?: unknown
      animate?: unknown
      transition?: unknown
    }) => <span {...props}>{children}</span>,
  },
}))

vi.mock('../_components/CompleteCard', () => ({
  default: ({ hollandCode }: { hollandCode: string }) => <div data-testid="complete-card">{hollandCode}</div>,
}))

const result: AssessmentResult = {
  hollandCode: 'SA',
  riasec: {
    R: { score: 10, rank: 6, confidence: 'low' },
    I: { score: 25, rank: 4, confidence: 'medium' },
    A: { score: 82, rank: 2, confidence: 'high' },
    S: { score: 90, rank: 1, confidence: 'high' },
    E: { score: 45, rank: 3, confidence: 'medium' },
    C: { score: 20, rank: 5, confidence: 'low' },
  },
  workValues: {
    top: ['REL'],
    all: {
      ACH: { score: 20, confidence: 'low' },
      IND: { score: 40, confidence: 'medium' },
      REC: { score: 30, confidence: 'low' },
      REL: { score: 90, confidence: 'high' },
      SUP: { score: 50, confidence: 'medium' },
      WC: { score: 60, confidence: 'medium' },
    },
  },
  workContext: {
    structureVariety: { lean: 'variety', strength: 70, confidence: 'high' },
    indoorOutdoor: { lean: 'indoor', strength: 55, confidence: 'medium' },
    soloTeam: { lean: 'team', strength: 65, confidence: 'medium' },
  },
  meta: {
    itemsAnswered: 30,
    itemsSkipped: 2,
    completedAt: '2026-08-29T10:00:00.000Z',
    engineVersion: 'v1.0.0',
    inconsistencyFlag: false,
  },
}

const posterior: Posterior = {
  riasec: {
    R: { mean: 0, variance: 1 },
    I: { mean: 0, variance: 1 },
    A: { mean: 0, variance: 1 },
    S: { mean: 0, variance: 1 },
    E: { mean: 0, variance: 1 },
    C: { mean: 0, variance: 1 },
  },
  workValues: {
    ACH: { mean: 0, variance: 1 },
    IND: { mean: 0, variance: 1 },
    REC: { mean: 0, variance: 1 },
    REL: { mean: 0, variance: 1 },
    SUP: { mean: 0, variance: 1 },
    WC: { mean: 0, variance: 1 },
  },
  workContext: {
    structureVariety: { mean: 0, variance: 1 },
    indoorOutdoor: { mean: 0, variance: 1 },
    soloTeam: { mean: 0, variance: 1 },
  },
}

function jsonResponse(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
}

function deferredResponse() {
  let resolve!: (value: Response) => void
  const promise = new Promise<Response>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function optionButtons(label: string) {
  return screen.getAllByRole('button', { name: new RegExp(label) })
}

describe('PreferencesPage', () => {
  beforeEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
    useAppStore.getState().reset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    useAppStore.getState().reset()
  })

  it('loads saved results when the active session has already stopped', async () => {
    const sessionResponse = deferredResponse()
    const resultResponse = deferredResponse()
    const fetchMock = vi.fn<typeof fetch>()
      .mockReturnValueOnce(sessionResponse.promise)
      .mockReturnValueOnce(resultResponse.promise)
    vi.stubGlobal('fetch', fetchMock)

    render(<PreferencesPage />)

    await act(async () => {
      sessionResponse.resolve(jsonResponse({ active: { sessionId: 'sess-1', stopped: true } }))
      await Promise.resolve()
      resultResponse.resolve(jsonResponse({ result, sessionId: 'sess-1' }))
      await Promise.resolve()
    })

    expect(await screen.findByTestId('complete-card')).toHaveTextContent('SA')
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/assessment/session')
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/assessment/result')
  })

  it('keeps the current question retryable when answer submission fails', async () => {
    vi.useFakeTimers()
    const item = at(items, 0)
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementation((input) => {
        if (input === '/api/assessment/response') {
          return Promise.resolve(jsonResponse({ error: 'database unavailable' }, { status: 500 }))
        }
        return Promise.resolve(jsonResponse({ active: null }))
      })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal('fetch', fetchMock)

    act(() => {
      useAppStore.getState().startSession('sess-1', item)
      useAppStore.setState({ itemsAnswered: 5, posteriorSnapshot: posterior })
    })

    render(<PreferencesPage />)

    const firstChoice = at(optionButtons(item.option1.text), 0)
    fireEvent.click(firstChoice)

    expect(firstChoice).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Skip/ })).toBeDisabled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(220)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(errorSpy).toHaveBeenCalledWith('[preferences] submit failed:', expect.any(Error))
    expect(toast.error).toHaveBeenCalledWith('That answer didn\u2019t save. Please try again.')

    expect(fetchMock).toHaveBeenCalledWith('/api/assessment/response', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: expect.stringContaining('"sessionId":"sess-1"'),
    })
    expect(screen.getByRole('progressbar', { name: 'Assessment progress' })).toHaveAttribute('aria-valuenow', '5')
    expect(at(optionButtons(item.option1.text), 0)).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: /Skip/ })).toBeEnabled()
  })

  describe('when the server already has the answer but its reply was lost', () => {
    const shown = chooseFirstItem(items, startSession({ bank: items }))
    const next = chooseFirstItem(items.filter(item => item.id !== shown.id), startSession({ bank: items }))

    async function retry(status: number, active: unknown, { finishedSession = 'sess-1', resumeStatus = 200 } = {}) {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        if (input === '/api/assessment/response') return jsonResponse({ error: 'rejected' }, { status })
        if (input === '/api/assessment/result') return jsonResponse({ result, sessionId: finishedSession })
        return jsonResponse(resumeStatus === 200 ? { active } : { error: 'down' }, { status: resumeStatus })
      })
      vi.stubGlobal('fetch', fetchMock)
      act(() => useAppStore.getState().startSession('sess-1', shown))
      render(<PreferencesPage />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Skip/ }))
      })
    }

    it('moves to the question the server is waiting on', async () => {
      await retry(409, { sessionId: 'sess-1', item: next, itemsAnswered: 4 })
      expect((await screen.findAllByRole('button', { name: new RegExp(next.option1.text) })).length).toBeGreaterThan(0)
      expect(screen.getByRole('progressbar', { name: 'Assessment progress' })).toHaveAttribute('aria-valuenow', '4')
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('shows the result the server replays when the lost reply was for the last answer', async () => {
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        if (input === '/api/assessment/response') return jsonResponse({ kind: 'stop', result })
        return jsonResponse({ active: null })
      })
      vi.stubGlobal('fetch', fetchMock)
      act(() => useAppStore.getState().startSession('sess-1', shown))
      render(<PreferencesPage />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Skip/ }))
      })
      expect(await screen.findByTestId('complete-card')).toHaveTextContent('SA')
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('shows the result when resuming finishes the session', async () => {
      await retry(409, { sessionId: 'sess-1', item: null, itemsAnswered: 30, stopped: true })
      expect(await screen.findByTestId('complete-card')).toHaveTextContent('SA')
    })

    it('returns to the start when the session is over', async () => {
      await retry(404, null)
      expect(await screen.findByRole('button', { name: /go/i })).toBeInTheDocument()
      expect(screen.queryByTestId('complete-card')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Skip/ })).not.toBeInTheDocument()
      expect(toast.error).toHaveBeenCalledTimes(1)
    })

    it('does not show a result that belongs to another session', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await retry(409, { sessionId: 'sess-1', item: null, itemsAnswered: 30, stopped: true }, { finishedSession: 'sess-0' })
      expect(screen.queryByTestId('complete-card')).not.toBeInTheDocument()
      expect(toast.error).toHaveBeenCalledTimes(1)
    })

    it('keeps the question when the session lookup fails', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await retry(404, null, { resumeStatus: 500 })
      expect(screen.queryByTestId('complete-card')).not.toBeInTheDocument()
      expect(toast.error).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: /Skip/ })).toBeEnabled()
    })

    it('reports the failure when the server has nothing to resume', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      await retry(409, { sessionId: 'sess-1', item: null, itemsAnswered: 4 })
      expect(toast.error).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: /Skip/ })).toBeEnabled()
    })
  })
})
