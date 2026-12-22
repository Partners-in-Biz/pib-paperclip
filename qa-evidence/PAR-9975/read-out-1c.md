# Cockpit own checks, 24-hour read-out (PAR-11235)

Window 2026-11-13 10:20:34 to 2026-11-14 10:20:34 UTC. Source: journal lines "Cockpit own checks" (plugin_logs was empty). 533 lines, 5 boots. Times in ms: median / second-highest / highest (n). Only trigger=job, incomplete=false lines, state ran.


## All four companies, boot ALL (0.27.9 + 0.27.11), 98 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 18 | 19509 | 22460 | 97 |
| part | proof | 20 | 18427 | 19341 | 97 |
| part | client-effort | 71 | 11805 | 12763 | 98 |
| part | review-routing | 13 | 5585 | 5658 | 97 |
| part | backlog | 161 | 5400 | 5409 | 97 |
| part | approvals | 171 | 4774 | 5092 | 97 |
| part | role-drift | 117 | 1871 | 2194 | 97 |
| part | grants | 57 | 823 | 864 | 97 |
| part | improvements | 27 | 278 | 293 | 97 |
| part | client-sends | 19 | 229 | 389 | 97 |
| part | custody | 16 | 160 | 260 | 97 |
| part | memory-signal | 25 | 141 | 154 | 97 |
| part | unhandled-asks | 13 | 109 | 178 | 97 |
| part | credentials | 10 | 108 | 153 | 97 |
| part | goals | 10 | 107 | 206 | 97 |
| part | run-profile | 5 | 98 | 126 | 97 |
| part | model-key | 3 | 70 | 85 | 97 |
| part | skill-sync | 2 | 54 | 62 | 97 |
| part | roles-copy | 1 | 52 | 70 | 97 |
| part | acceptance | 2 | 41 | 56 | 97 |
| section | job-health | 11 | 216 | 250 | 98 |
| section | routine-health | 17 | 131 | 207 | 98 |
| section | watch | 165 | 1567 | 1628 | 98 |
| section | memory | 36 | 204 | 235 | 98 |
| section | roles | 37 | 332 | 500 | 98 |
| section | asks | 15 | 242 | 418 | 98 |
| section | activity | 9 | 70 | 118 | 98 |
| section | flows | 20 | 205 | 231 | 98 |
| sectionsMs (all sections ran) | total | 391 | 2424 | 2457 | 98 |

## All four companies, boot 6319db8c4d00 (0.27.9), 57 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 49 | 19297 | 22460 | 56 |
| part | proof | 52 | 17565 | 19341 | 56 |
| part | client-effort | 103 | 11764 | 12763 | 57 |
| part | review-routing | 38 | 5585 | 5658 | 56 |
| part | backlog | 406 | 5400 | 5409 | 56 |
| part | approvals | 269 | 4774 | 5092 | 56 |
| part | role-drift | 204 | 1871 | 2194 | 56 |
| part | grants | 88 | 823 | 864 | 56 |
| part | improvements | 65 | 278 | 293 | 56 |
| part | client-sends | 55 | 229 | 389 | 56 |
| part | custody | 49 | 160 | 260 | 56 |
| part | memory-signal | 39 | 141 | 154 | 56 |
| part | unhandled-asks | 26 | 109 | 178 | 56 |
| part | credentials | 17 | 108 | 153 | 56 |
| part | goals | 14 | 107 | 206 | 56 |
| part | run-profile | 8 | 86 | 98 | 56 |
| part | model-key | 4 | 70 | 85 | 56 |
| part | skill-sync | 3 | 54 | 62 | 56 |
| part | roles-copy | 2 | 52 | 70 | 56 |
| part | acceptance | 2 | 41 | 56 | 56 |
| section | job-health | 57 | 216 | 250 | 57 |
| section | routine-health | 56 | 131 | 207 | 57 |
| section | watch | 511 | 1567 | 1628 | 57 |
| section | memory | 66 | 194 | 204 | 57 |
| section | roles | 94 | 332 | 500 | 57 |
| section | asks | 34 | 242 | 418 | 57 |
| section | activity | 15 | 70 | 118 | 57 |
| section | flows | 54 | 205 | 231 | 57 |
| sectionsMs (all sections ran) | total | 993 | 2424 | 2457 | 57 |

## All four companies, boot 9a3d267059a4 (0.27.9), 27 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 12 | 18758 | 19509 | 27 |
| part | proof | 14 | 17154 | 18427 | 27 |
| part | client-effort | 36 | 10500 | 11805 | 27 |
| part | review-routing | 10 | 4586 | 4616 | 27 |
| part | backlog | 111 | 4366 | 4820 | 27 |
| part | approvals | 84 | 4313 | 4637 | 27 |
| part | role-drift | 67 | 277 | 477 | 27 |
| part | grants | 37 | 117 | 158 | 27 |
| part | client-sends | 12 | 86 | 88 | 27 |
| part | memory-signal | 16 | 50 | 65 | 27 |
| part | improvements | 19 | 38 | 39 | 27 |
| part | run-profile | 4 | 33 | 126 | 27 |
| part | credentials | 8 | 31 | 49 | 27 |
| part | unhandled-asks | 7 | 22 | 59 | 27 |
| part | custody | 10 | 21 | 58 | 27 |
| part | goals | 8 | 20 | 21 | 27 |
| part | model-key | 1 | 11 | 15 | 27 |
| part | roles-copy | 1 | 3 | 4 | 27 |
| part | acceptance | 1 | 3 | 5 | 27 |
| part | skill-sync | 1 | 3 | 5 | 27 |
| section | job-health | 9 | 23 | 35 | 27 |
| section | routine-health | 13 | 27 | 34 | 27 |
| section | watch | 105 | 920 | 1463 | 27 |
| section | memory | 22 | 61 | 235 | 27 |
| section | roles | 24 | 94 | 173 | 27 |
| section | asks | 8 | 65 | 67 | 27 |
| section | activity | 6 | 18 | 22 | 27 |
| section | flows | 15 | 35 | 100 | 27 |
| sectionsMs (all sections ran) | total | 202 | 1084 | 1958 | 27 |

## All four companies, boot 986b7e8b6f50 (0.27.11), 14 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 13 | 18334 | 18594 | 14 |
| part | proof | 15 | 16811 | 17702 | 14 |
| part | client-effort | 35 | 10456 | 10523 | 14 |
| part | review-routing | 9 | 4105 | 4410 | 14 |
| part | backlog | 120 | 4027 | 4336 | 14 |
| part | approvals | 109 | 3975 | 4138 | 14 |
| part | role-drift | 55 | 120 | 294 | 14 |
| part | improvements | 20 | 69 | 115 | 14 |
| part | grants | 34 | 67 | 120 | 14 |
| part | client-sends | 14 | 58 | 78 | 14 |
| part | memory-signal | 19 | 46 | 47 | 14 |
| part | unhandled-asks | 8 | 21 | 26 | 14 |
| part | goals | 10 | 16 | 35 | 14 |
| part | run-profile | 4 | 15 | 29 | 14 |
| part | custody | 12 | 15 | 16 | 14 |
| part | credentials | 8 | 11 | 21 | 14 |
| part | model-key | 2 | 6 | 10 | 14 |
| part | skill-sync | 1 | 4 | 4 | 14 |
| part | roles-copy | 1 | 3 | 3 | 14 |
| part | acceptance | 1 | 2 | 2 | 14 |
| section | job-health | 8 | 11 | 97 | 14 |
| section | routine-health | 14 | 19 | 20 | 14 |
| section | watch | 90 | 691 | 764 | 14 |
| section | memory | 19 | 52 | 61 | 14 |
| section | roles | 21 | 32 | 132 | 14 |
| section | asks | 7 | 30 | 45 | 14 |
| section | activity | 8 | 22 | 34 | 14 |
| section | flows | 16 | 20 | 30 | 14 |
| sectionsMs (all sections ran) | total | 171 | 880 | 893 | 14 |

## PAR only, boot ALL (0.27.9 + 0.27.11), 24 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 18441 | 19509 | 22460 | 23 |
| part | proof | 16811 | 18427 | 19341 | 23 |
| part | client-effort | 10409 | 11805 | 12763 | 24 |
| part | review-routing | 4476 | 5585 | 5658 | 23 |
| part | backlog | 4394 | 5400 | 5409 | 23 |
| part | approvals | 4265 | 4774 | 5092 | 23 |
| part | role-drift | 221 | 1871 | 2194 | 23 |
| part | grants | 82 | 823 | 864 | 23 |
| part | client-sends | 86 | 203 | 229 | 23 |
| part | improvements | 37 | 160 | 278 | 23 |
| part | memory-signal | 54 | 136 | 141 | 23 |
| part | custody | 20 | 108 | 260 | 23 |
| part | unhandled-asks | 41 | 106 | 109 | 23 |
| part | run-profile | 24 | 98 | 126 | 23 |
| part | credentials | 11 | 72 | 108 | 23 |
| part | goals | 12 | 67 | 92 | 23 |
| part | skill-sync | 3 | 52 | 54 | 23 |
| part | model-key | 2 | 38 | 40 | 23 |
| part | acceptance | 2 | 14 | 31 | 23 |
| part | roles-copy | 2 | 9 | 22 | 23 |
| section | job-health | 15 | 146 | 153 | 24 |
| section | routine-health | 17 | 91 | 110 | 24 |
| section | watch | 1208 | 1567 | 1628 | 24 |
| section | memory | 81 | 155 | 235 | 24 |
| section | roles | 86 | 256 | 332 | 24 |
| section | asks | 66 | 242 | 418 | 24 |
| section | activity | 10 | 65 | 69 | 24 |
| section | flows | 24 | 163 | 191 | 24 |
| sectionsMs (all sections ran) | total | 1602 | 2418 | 2457 | 24 |

## PAR only, boot 6319db8c4d00 (0.27.9), 15 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 18448 | 19297 | 22460 | 14 |
| part | proof | 17123 | 17565 | 19341 | 14 |
| part | client-effort | 10475 | 11764 | 12763 | 15 |
| part | review-routing | 4617 | 5585 | 5658 | 14 |
| part | backlog | 4522 | 5400 | 5409 | 14 |
| part | approvals | 4289 | 4774 | 5092 | 14 |
| part | role-drift | 496 | 1871 | 2194 | 14 |
| part | grants | 88 | 823 | 864 | 14 |
| part | client-sends | 129 | 203 | 229 | 14 |
| part | improvements | 65 | 160 | 278 | 14 |
| part | memory-signal | 75 | 136 | 141 | 14 |
| part | custody | 53 | 108 | 260 | 14 |
| part | unhandled-asks | 58 | 106 | 109 | 14 |
| part | run-profile | 31 | 86 | 98 | 14 |
| part | credentials | 18 | 72 | 108 | 14 |
| part | goals | 38 | 67 | 92 | 14 |
| part | skill-sync | 4 | 52 | 54 | 14 |
| part | model-key | 2 | 38 | 40 | 14 |
| part | acceptance | 2 | 14 | 31 | 14 |
| part | roles-copy | 2 | 9 | 22 | 14 |
| section | job-health | 70 | 146 | 153 | 15 |
| section | routine-health | 56 | 91 | 110 | 15 |
| section | watch | 1382 | 1567 | 1628 | 15 |
| section | memory | 104 | 128 | 155 | 15 |
| section | roles | 107 | 256 | 332 | 15 |
| section | asks | 163 | 242 | 418 | 15 |
| section | activity | 17 | 65 | 69 | 15 |
| section | flows | 79 | 163 | 191 | 15 |
| sectionsMs (all sections ran) | total | 1797 | 2418 | 2457 | 15 |

## PAR only, boot 9a3d267059a4 (0.27.9), 6 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 18532 | 18758 | 19509 | 6 |
| part | proof | 16377 | 17154 | 18427 | 6 |
| part | client-effort | 10315 | 10500 | 11805 | 6 |
| part | review-routing | 4435 | 4586 | 4616 | 6 |
| part | backlog | 4283 | 4366 | 4820 | 6 |
| part | approvals | 4281 | 4313 | 4637 | 6 |
| part | role-drift | 206 | 277 | 477 | 6 |
| part | grants | 79 | 117 | 158 | 6 |
| part | client-sends | 63 | 86 | 88 | 6 |
| part | memory-signal | 40 | 50 | 65 | 6 |
| part | improvements | 28 | 32 | 38 | 6 |
| part | run-profile | 23 | 24 | 126 | 6 |
| part | unhandled-asks | 21 | 22 | 59 | 6 |
| part | custody | 17 | 20 | 58 | 6 |
| part | goals | 11 | 20 | 21 | 6 |
| part | credentials | 9 | 11 | 49 | 6 |
| part | model-key | 2 | 4 | 15 | 6 |
| part | skill-sync | 2 | 3 | 5 | 6 |
| part | roles-copy | 1 | 2 | 2 | 6 |
| part | acceptance | 2 | 2 | 5 | 6 |
| section | job-health | 9 | 9 | 12 | 6 |
| section | routine-health | 11 | 13 | 14 | 6 |
| section | watch | 819 | 920 | 1463 | 6 |
| section | memory | 50 | 61 | 235 | 6 |
| section | roles | 46 | 94 | 173 | 6 |
| section | asks | 40 | 65 | 67 | 6 |
| section | activity | 7 | 8 | 18 | 6 |
| section | flows | 16 | 23 | 26 | 6 |
| sectionsMs (all sections ran) | total | 955 | 1084 | 1958 | 6 |

## PAR only, boot 986b7e8b6f50 (0.27.11), 3 job lines

| kind | name | median | 2nd-highest | highest | n |
|---|---|---|---|---|---|
| part | measure | 18334 | 18334 | 18594 | 3 |
| part | proof | 16811 | 16811 | 17702 | 3 |
| part | client-effort | 10456 | 10456 | 10523 | 3 |
| part | review-routing | 4105 | 4105 | 4410 | 3 |
| part | backlog | 4027 | 4027 | 4336 | 3 |
| part | approvals | 3975 | 3975 | 4138 | 3 |
| part | role-drift | 120 | 120 | 294 | 3 |
| part | grants | 67 | 67 | 120 | 3 |
| part | client-sends | 58 | 58 | 78 | 3 |
| part | memory-signal | 46 | 46 | 47 | 3 |
| part | improvements | 35 | 35 | 37 | 3 |
| part | unhandled-asks | 21 | 21 | 26 | 3 |
| part | run-profile | 15 | 15 | 29 | 3 |
| part | custody | 13 | 13 | 16 | 3 |
| part | goals | 9 | 9 | 11 | 3 |
| part | credentials | 8 | 8 | 9 | 3 |
| part | roles-copy | 2 | 2 | 3 | 3 |
| part | skill-sync | 2 | 2 | 4 | 3 |
| part | model-key | 1 | 1 | 2 | 3 |
| part | acceptance | 1 | 1 | 2 | 3 |
| section | job-health | 9 | 9 | 97 | 3 |
| section | routine-health | 15 | 15 | 20 | 3 |
| section | watch | 691 | 691 | 764 | 3 |
| section | memory | 37 | 37 | 61 | 3 |
| section | roles | 14 | 14 | 22 | 3 |
| section | asks | 30 | 30 | 30 | 3 |
| section | activity | 9 | 9 | 22 | 3 |
| section | flows | 16 | 16 | 16 | 3 |
| sectionsMs (all sections ran) | total | 880 | 880 | 893 | 3 |

## Other numbers (all from the same 533 lines)

- Step 0: all 533 lines carry companyId, boot, trigger, totalMs, sectionsMs, incomplete, lostPart, stopCode, parts, sections; all scalar (lostPart is "" when nothing was lost). PASS.
- Lines: job 98 (all incomplete=false), call 425 (201 incomplete), brief 10 (9 incomplete). Companies: PAR 453, three others 27/27/26.
- Incomplete share, trigger brief/call: 210 of 435 = 48.3 % (PAR 210 of 429; the other three companies 0 of 6). Per boot: 6319db8c4d00 150/317, 672b7e95e8e0 1/1, 9a3d267059a4 53/98, 997f186c14ea 4/12, 986b7e8b6f50 2/7. Distinct boot values: 5.
- Loads per full pass (PAR, non-job lines per boot): complete with 0 incomplete before: 162; after 1: 31; after 2: 16; after 3: 11; after 15/16/18/23/24: 5 (one each, passes of 16-25 loads); ended at a job line: 14; open at end of boot: 1 (672b7e95e8e0, one-line boot). By the plan rule 15 rows count as "more than 3" plus the 16 that completed on the 4th load or later.
- Lost parts: client-effort 51, measure 38, proof 26, backlog 20, acceptance 1, credentials 1, client-sends 1, memory-signal 1. Held entries: measure 34, proof 24, client-effort 19. stopCode: -32005 on 139 lines (134 call, 5 brief), 0 on 394; every -32005 line has a lostPart and every lostPart line has -32005.
- Bar 2 (no ran after lost): 0 lines break it.
- Bar 3 (a part lost more than twice in 10 minutes, per company and boot): 2 incidents, both PAR on boot 6319db8c4d00 (0.27.9): measure lost 4 times 11:55:04-11:56:02 (each run took 33-36 s, so the runs overlapped; held starts at 11:56:44); proof lost 3 times 14:32:51-14:32:57 (brief, brief, call). None on the later boots.
- Bar 1 (PAR job line every hour): 24 lines, 1 per window-hour for hours 2-24 (14:00:43 is a second line in one hour); window-hour 1 (10:20:34-11:20:34) has none, first job line 11:22:04. Other companies: 25, 25, 24 lines.
- Refused reads (journal, plugin c2a2e51a): 15,396 lines, 2 per refusal. All ERROR host handler error / invocation scope; no WARN "plugin scope refusal" line in the window (PAR-11072 not live). Lines per hour (UTC, 13 Nov 10h to 14 Nov 10h): 702 (partial), 349, 343, 1475, 991, 360, 316, 613, 614, 828, 557, 828, 827, 296, 997, 937, 607, 838, 1094, 571, 943, 296, 7, 7, 0 (partial). Drop to 7 an hour after the 0.27.11 upgrade at 06:22:34. By method: state.get 13,882, issues.listComments 1,016, agents.list 270, companies.get 141, companies.list 46, approvals.list 20, issues.list 18, state.set 2, config.get 1.
- Versions in the window: 0.27.9 until 06:22:34 on 14 Nov (3 boots: 6319db8c4d00, 672b7e95e8e0, 9a3d267059a4), then 0.27.11 (2 boots: 997f186c14ea, 986b7e8b6f50). 0.27.10 was never installed on its own.

## Rule inputs for Noor (PAR job lines, incomplete=false, n=24)

- R0: 24 lines, 0 incomplete. Not triggered (20 needed).
- W = second-highest time of the slowest part: measure 19,509 ms (proof 18,427; client-effort 11,805; then three parts at 4.8-5.6 s).
- S = second-highest sectionsMs: 2,418 ms.
- S + W = 21,927 ms. Under 25 s; over 6 s.
- Non-job incomplete share 48.3 %, passes of more than 3 loads exist (above).
