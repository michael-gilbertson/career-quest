'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { toast } from 'sonner'
import { useAppStore } from '@/store/appStore'
import { useShallow } from 'zustand/react/shallow'
import OptionCard from './_components/OptionCard'
import IntroCard from './_components/IntroCard'
import CompleteCard from './_components/CompleteCard'
import ConfidenceMeter from './_components/ConfidenceMeter'
import PeekModal from './_components/PeekModal'
import InconsistencyModal from './_components/InconsistencyModal'
import { useWyrImagePreload } from './_hooks/useWyrImagePreload'
import { GradeBand, Item, Posterior, AssessmentResult } from '@/lib/assessment'

type Progress =
  | { kind: 'none' }
  | { kind: 'question', sessionId: string, item: Item, itemsAnswered: number }
  | { kind: 'complete', result: AssessmentResult }

async function getJson(path: string) {
  const res = await fetch(path)
  if (!res.ok) throw new Error(`${path} answered ${res.status}`)
  return res.json()
}

async function fetchProgress(): Promise<Progress> {
  const { active } = await getJson('/api/assessment/session')
  if (active?.stopped) {
    const { result, sessionId } = await getJson('/api/assessment/result')
    return result && sessionId === active.sessionId ? { kind: 'complete', result } : { kind: 'none' }
  }
  if (!active?.item) return { kind: 'none' }
  return { kind: 'question', sessionId: active.sessionId, item: active.item, itemsAnswered: active.itemsAnswered }
}

export default function PreferencesPage() {
  useWyrImagePreload()

  const {
    phase, sessionId, currentItem, itemsAnswered, posteriorSnapshot,
    result, inconsistencyDismissed,
    setPhase, startSession, receiveNext, receiveStop,
    dismissInconsistency, reset,
  } = useAppStore(useShallow(s => ({
    phase: s.phase, sessionId: s.sessionId,
    currentItem: s.currentItem, itemsAnswered: s.itemsAnswered,
    posteriorSnapshot: s.posteriorSnapshot, result: s.result,
    inconsistencyDismissed: s.inconsistencyDismissed,
    setPhase: s.setPhase,
    startSession: s.startSession, receiveNext: s.receiveNext,
    receiveStop: s.receiveStop, dismissInconsistency: s.dismissInconsistency,
    reset: s.reset,
  })))

  const [selectedOption, setSelectedOption] = useState<1 | 2 | null>(null)
  const [showCheckmark, setShowCheckmark] = useState(false)
  const [peekOpen, setPeekOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const shownAtRef = useRef<number>(0)
  const pendingSubmitRef = useRef<number | null>(null)
  const questionRef = useRef<HTMLDivElement>(null)

  // Each answer swaps the motion.div key, unmounting the focused OptionCard and
  // dropping keyboard/screen-reader focus to <body>. Re-anchor focus on the new
  // question container so keyboard users aren't stranded every question.
  useEffect(() => {
    if (phase === 'question' && currentItem) {
      questionRef.current?.focus()
    }
  }, [phase, currentItem])

  useEffect(() => () => {
    if (pendingSubmitRef.current !== null) {
      window.clearTimeout(pendingSubmitRef.current)
    }
  }, [])

  // Covers client-side nav back into an in-flight session, where the Zustand
  // store retains phase='question' + currentItem but the ref re-initializes to 0.
  useEffect(() => {
    if (phase === 'question' && currentItem && shownAtRef.current === 0) {
      shownAtRef.current = Date.now()
    }
  }, [phase, currentItem])

  const applyProgress = useCallback((progress: Progress) => {
    if (progress.kind === 'complete') {
      receiveStop(progress.result)
    }
    else if (progress.kind === 'question') {
      startSession(progress.sessionId, progress.item)
      useAppStore.setState({ itemsAnswered: progress.itemsAnswered })
      shownAtRef.current = Date.now()
    }
  }, [receiveStop, startSession])

  // Resume on first mount. Treat legacy persisted 'grade' phase as 'intro'.
  useEffect(() => {
    if (phase === 'grade') {
      setPhase('intro')
      return
    }
    if (phase !== 'intro') return
    let cancelled = false
    fetchProgress()
      .then((progress) => {
        if (!cancelled) applyProgress(progress)
      })
      .catch(err => console.error('[preferences] resume fetch failed:', err))
    return () => {
      cancelled = true
    }
  }, [phase, applyProgress, setPhase])

  const beginNewSession = useCallback(async (band: GradeBand | null) => {
    setPhase('loading')
    try {
      const res = await fetch('/api/assessment/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gradeBand: band ?? undefined }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to start session')
      startSession(data.sessionId, data.item as Item)
      shownAtRef.current = Date.now()
    }
    catch (err) {
      console.error('[preferences] start failed:', err)
      toast.error('Couldn’t start the assessment. Check your connection and try again.')
      setPhase('intro')
    }
  }, [setPhase, startSession])

  const returnToIntro = useCallback(() => {
    reset()
    setPhase('intro')
  }, [reset, setPhase])

  const submitChoice = useCallback(async (choice: 1 | 2 | null) => {
    if (!sessionId || !currentItem || submitting) return
    setSubmitting(true)
    const responseMs = Date.now() - shownAtRef.current
    try {
      const res = await fetch('/api/assessment/response', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, itemId: currentItem.id, choice, responseMs }),
      })
      // The server may hold this answer already if its earlier reply was lost.
      // A finished session replays its own result as a normal 'stop' reply, so
      // 404 here means the session is gone; resume whatever is active instead.
      if (res.status === 409 || res.status === 404) {
        const progress = await fetchProgress()
        if (progress.kind !== 'none') {
          applyProgress(progress)
          return
        }
        if (res.status === 404) {
          returnToIntro()
          toast.error('That assessment has ended. You can start a new one.')
          return
        }
      }
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || 'Failed to submit')
      if (data.kind === 'stop') {
        receiveStop(data.result as AssessmentResult)
      }
      else {
        receiveNext(data.item as Item, data.itemsAnswered, data.posteriorSnapshot as Posterior)
        shownAtRef.current = Date.now()
      }
    }
    catch (err) {
      console.error('[preferences] submit failed:', err)
      // The finally block clears the selection, so the question stays
      // answerable — the user can just tap their choice again.
      toast.error('That answer didn’t save. Please try again.')
    }
    finally {
      setSelectedOption(null)
      setShowCheckmark(false)
      setSubmitting(false)
    }
  }, [sessionId, currentItem, submitting, applyProgress, receiveNext, receiveStop, returnToIntro])

  const handleOptionSelect = (option: 1 | 2) => {
    if (selectedOption !== null || submitting) return
    setSelectedOption(option)
    setShowCheckmark(true)
    pendingSubmitRef.current = window.setTimeout(() => submitChoice(option), 220)
  }

  const handleSkip = () => {
    if (selectedOption !== null || submitting) return
    submitChoice(null)
  }

  if (phase === 'intro') {
    return <IntroCard onStart={() => beginNewSession(null)} />
  }
  if (phase === 'loading') {
    return (
      <div className="flex flex-col items-center gap-3 pt-24 text-muted-foreground">
        <span className="loading loading-spinner loading-md text-primary" aria-hidden />
        Starting…
      </div>
    )
  }
  if (phase === 'complete' && result) {
    const showInconsistency = result.meta.inconsistencyFlag && !inconsistencyDismissed
    return (
      <>
        <CompleteCard hollandCode={result.hollandCode} onRetake={returnToIntro} />
        {showInconsistency && <InconsistencyModal onDismiss={dismissInconsistency} onRetake={returnToIntro} />}
      </>
    )
  }
  if (phase !== 'question' || !currentItem) return null

  return (
    <>
      <ConfidenceMeter itemsAnswered={itemsAnswered} />

      <div className="text-center mb-8 mt-6">
        <h1 className="font-serif text-2xl sm:text-3xl text-foreground">Would you rather...</h1>
      </div>

      <AnimatePresence mode="wait">
        <motion.div
          key={currentItem.id}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -12 }}
          transition={{ duration: 0.15, ease: 'easeOut' }}
        >
          <div ref={questionRef} tabIndex={-1} className="relative w-full max-w-3xl mx-auto outline-none">
            <div className="block sm:hidden space-y-4">
              <OptionCard option={currentItem.option1} isSelected={selectedOption === 1} showCheckmark={showCheckmark} onClick={() => handleOptionSelect(1)} />
              <OptionCard option={currentItem.option2} isSelected={selectedOption === 2} showCheckmark={showCheckmark} onClick={() => handleOptionSelect(2)} />
            </div>
            <div className="hidden sm:grid grid-cols-2 gap-6">
              <OptionCard option={currentItem.option1} isSelected={selectedOption === 1} showCheckmark={showCheckmark} onClick={() => handleOptionSelect(1)} />
              <OptionCard option={currentItem.option2} isSelected={selectedOption === 2} showCheckmark={showCheckmark} onClick={() => handleOptionSelect(2)} />
            </div>
          </div>
        </motion.div>
      </AnimatePresence>

      <div className="flex justify-center gap-3 mt-6 flex-wrap">
        {itemsAnswered >= 13 && (
          <button type="button" onClick={() => setPeekOpen(true)} className="px-5 py-2 rounded-full text-sm border border-border text-muted-foreground hover:border-border-hover hover:text-primary-soft transition-all">
            Peek at profile
          </button>
        )}
        <button type="button" onClick={handleSkip} disabled={selectedOption !== null || submitting} className="px-5 py-2 rounded-full text-sm border border-border text-muted-foreground hover:border-border-hover hover:text-primary-soft transition-all disabled:opacity-30">
          Skip →
        </button>
      </div>

      {peekOpen && <PeekModal posterior={posteriorSnapshot} onClose={() => setPeekOpen(false)} />}
    </>
  )
}
