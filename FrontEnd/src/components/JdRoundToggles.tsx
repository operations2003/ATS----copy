'use client';

import React from 'react';

export const INTERVIEW_ROUND_OPTIONS = [
  {
    key: 'Round 1',
    label: 'Round 1',
    subtitle: 'Initial technical or recruiter screening interview',
    accent: 'text-[#7E22CE] bg-[#F3E8FF] border-[#E9D5FF]',
  },
  {
    key: 'Round 2',
    label: 'Round 2',
    subtitle: 'Second technical or hiring manager evaluation',
    accent: 'text-[#4338CA] bg-[#E0E7FF] border-[#C7D2FE]',
  },
  {
    key: 'Round 3',
    label: 'Round 3',
    subtitle: 'Final panel or client leadership interview',
    accent: 'text-[#0F766E] bg-[#CCFBF1] border-[#99F6E4]',
  },
] as const;

export const DEFAULT_ENABLED_ROUNDS: string[] = ['Round 1', 'Round 2', 'Round 3'];

export function buildPipelineStagesFromRounds(enabledRounds: string[]): string[] {
  const validSet = new Set(enabledRounds);
  const activeRounds = INTERVIEW_ROUND_OPTIONS.map((r) => r.key).filter((k) => validSet.has(k));
  return ['Screened', 'Shortlisted', ...activeRounds, 'Selected', 'Joined'];
}

interface JdRoundTogglesProps {
  enabledRounds: string[];
  onChange: (nextRounds: string[]) => void;
  title?: string;
  compact?: boolean;
}

export default function JdRoundToggles({
  enabledRounds,
  onChange,
  title = 'Pipeline Interview Rounds (ON / OFF)',
  compact = false,
}: JdRoundTogglesProps) {
  const enabledSet = new Set(enabledRounds);
  const canonicalOrder = INTERVIEW_ROUND_OPTIONS.map((r) => r.key);

  const toggleRound = (roundKey: string) => {
    const nextSet = new Set(enabledSet);
    if (nextSet.has(roundKey)) {
      nextSet.delete(roundKey);
    } else {
      nextSet.add(roundKey);
    }
    onChange(canonicalOrder.filter((k) => nextSet.has(k)));
  };

  const previewStages = buildPipelineStagesFromRounds(enabledRounds);

  return (
    <div className="rounded-2xl border border-slate-200 bg-slate-50/75 p-3.5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs font-extrabold text-slate-800">{title}</p>
          <p className="text-[11px] text-slate-500">
            Turn interview rounds ON or OFF for this JD. Core stages (Screened, Shortlisted, Selected, Joined) stay active.
          </p>
        </div>
        <div className="flex items-center gap-1">
          {[
            { label: 'All 3', rounds: ['Round 1', 'Round 2', 'Round 3'] },
            { label: 'R1–R2', rounds: ['Round 1', 'Round 2'] },
            { label: 'R1 Only', rounds: ['Round 1'] },
            { label: 'None', rounds: [] as string[] },
          ].map((preset) => {
            const matches =
              preset.rounds.length === enabledRounds.length &&
              preset.rounds.every((r) => enabledSet.has(r));
            return (
              <button
                key={preset.label}
                type="button"
                onClick={() => onChange(preset.rounds)}
                className={`px-2 py-0.5 rounded-lg text-[10px] font-bold border transition cursor-pointer ${
                  matches
                    ? 'bg-[#3563E9] text-white border-[#3563E9]'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className={compact ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-1 sm:grid-cols-3 gap-2'}>
        {INTERVIEW_ROUND_OPTIONS.map((round) => {
          const isOn = enabledSet.has(round.key);
          return (
            <div
              key={round.key}
              onClick={() => toggleRound(round.key)}
              className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 transition cursor-pointer select-none ${
                isOn
                  ? 'bg-white border-emerald-300 shadow-2xs ring-1 ring-emerald-100'
                  : 'bg-slate-100/80 border-slate-200 opacity-80'
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span
                    className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-extrabold ${
                      isOn ? round.accent : 'bg-slate-200 text-slate-500 border-slate-300'
                    }`}
                  >
                    {round.label}
                  </span>
                </div>
                {!compact && (
                  <p className="mt-1 text-[10px] text-slate-500 leading-tight line-clamp-2">
                    {round.subtitle}
                  </p>
                )}
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={isOn}
                aria-label={`${round.label} toggle`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleRound(round.key);
                }}
                className="flex items-center gap-1.5 shrink-0 cursor-pointer"
              >
                <span
                  className={`text-[10px] font-black tracking-wide ${
                    isOn ? 'text-emerald-700' : 'text-slate-400'
                  }`}
                >
                  {isOn ? 'ON' : 'OFF'}
                </span>
                <span
                  className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${
                    isOn ? 'bg-emerald-500' : 'bg-slate-300'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      isOn ? 'translate-x-[18px]' : 'translate-x-[3px]'
                    }`}
                  />
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {/* Live Pipeline Preview Strip */}
      <div className="pt-1 border-t border-slate-200/70">
        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1.5">
          Active Pipeline Flow ({previewStages.length} Stages)
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {previewStages.map((stage, idx) => (
            <React.Fragment key={stage}>
              <span
                className={`inline-flex items-center rounded-lg px-2 py-0.5 text-[10px] font-bold border ${
                  stage.startsWith('Round')
                    ? 'bg-[#EFF4FF] text-[#3563E9] border-[#C7D7FE]'
                    : 'bg-white text-slate-700 border-slate-200'
                }`}
              >
                {stage}
              </span>
              {idx < previewStages.length - 1 && (
                <span className="text-[10px] font-bold text-slate-400">→</span>
              )}
            </React.Fragment>
          ))}
        </div>
      </div>
    </div>
  );
}
