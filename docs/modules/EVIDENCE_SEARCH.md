# 根拠検索Module — Evidence Search

このDocumentはAstera v8の**根拠検索Module**だけを扱います。

- Canonical architecture: [`../ARCHITECTURE.md`](../ARCHITECTURE.md)
- File ownership map: [`../MODULE_MAP.md`](../MODULE_MAP.md)
- Judgment Material: [`JUDGMENT_MATERIAL_GENERATION.md`](JUDGMENT_MATERIAL_GENERATION.md)
- Evaluation / Verification: [`EVALUATION_VERIFICATION.md`](EVALUATION_VERIFICATION.md)
- HTTP contract: [`../API_REFERENCE.md`](../API_REFERENCE.md)

---

## 1. Purpose

根拠検索Moduleの目的は、**Claimを判断するために必要な外部事実を、検索可能・検証可能・追跡可能なEvidenceとして取得し、採用可能なEvidenceと未解決状態を正直に返すこと**です。

検索結果候補をそのままTruthへしません。

---

## 2. Primary effect

- AIの記憶や推測をEvidenceとして扱わない
- 専門・権威Sourceを検索できる
- 一般・最新Sourceを検索できる
- Provider固有結果を共通Candidateへ正規化できる
- Duplicate / Lineage / Conflict / Freshness / Coverageを測定できる
- Initial gate後に必要な場合だけReinforcementを行える
- Evidence不足とRetrieval failureを分離できる
- Final gateを通過しないCandidateを採用Evidenceとして公開しない
- Paid provider / Payment executionを決定論的無料検索Contractから分離する

---

## 3. Search routes

Search Request contractには次の検索Classがあります。

```text
free_projection
free_current
free_general_web
```

Product architectureでは2つの補完経路として扱います。

### Route A — Specialist / Authoritative

- 専門DB
- 公式Registry
- 規格・標準
- 行政・法令
- Research database
- Preselected authoritative sources
- Indexed specialist projection

目的:

> Domain authorityと専門性の高い根拠を取得する。

### Route B — General / Current

- General Web
- Official Web
- Official API
- Primary-source announcement
- Current specification / release information

目的:

> 現在性と一般検索可能性を補完し、専門Sourceだけでは拾えない更新情報を取得する。

2系統は同じ検索を二重実行するためではなく、**Authority / SpecializationとCurrentness / Discoverabilityを補完するため**です。

根拠検索を実行する場合は、**Route AとRoute Bを毎回ともに実行**します。用途によって片方だけを選ぶSelectorは設けず、双方のCandidateを統合してNormalize / Deduplicate / Conflict / Freshness / Coverage / Lineage / Information Qualityへ通します。

Runtime上のProvider分類は次のように扱います。

```text
FREE_PROJECTION    → Specialist / Authoritative
FREE_GENERAL_WEB   → General / Current
FREE_OFFICIAL_LIVE → Specialist / Authoritative と General / Current の橋渡しClass
```

`FREE_OFFICIAL_LIVE`は公式・権威Sourceでありながら現在情報をLive取得するため、片側へ固定しません。ただし、**1つのProvider実行だけを2 Route実行済みとは数えません**。Dual Route成立にはInitial phaseで少なくとも2つの異なるProvider実行が必要で、Specialist / AuthoritativeとGeneral / Currentの両方に実行記録が存在しなければFail-closedとします。

---

## 4. Canonical runtime flow

```text
Search Request
↓
Query Plan Compiler
↓
Provider Registry / Selection
↓
Bounded Provider Execution
↓
Candidate Normalization
↓
Deduplication
↓
Condition Measurement
↓
Lineage / Conflict / Freshness / Coverage
↓
Information Quality INITIAL
↓
REINFORCEMENT_REQUIRED ?
├─ No  → Final state
└─ Yes → Reinforcement search
          ↓
        Re-measurement
          ↓
        Information Quality FINAL
↓
FINAL_VALID ?
├─ Yes → Evidence published in result
└─ No  → Evidence not adopted
```

重要なInvariant:

```text
retrieved candidate ≠ adopted Evidence
adopted Evidence ≠ CONFIRMED Claim
```

Claim Confirmationは呼出し側のJudgment Material Generationが元ClaimへBindingして行います。

---

## 5. Information Quality contract

根拠検索ModuleのInformation Qualityは、汎用Evaluation v2とは別Contractです。

目的:

> Retrieved candidateをEvidenceとして採用可能か、決定論的条件で判定する。

評価対象には少なくとも次を含みます。

- requested condition accuracy
- provenance completeness
- source suitability
- corroboration
- freshness
- conflict
- coverage
- domain / overlay requirements
- required source roles

Blocking例:

- `NO_EVIDENCE_CANDIDATE`
- `NO_CORE_CONDITION`
- `CORE_CONDITION_CONTRADICTED`
- `REQUIRED_SOURCE_ROLE_MISSING`
- `STALE_CURRENT_EVIDENCE`
- `MAJOR_CONFLICT_UNRESOLVED`
- `CRITICAL_CONFLICT_UNRESOLVED`

Information QualityはGeneric v2 scoringへ再帰しません。

```text
Evidence Search
→ Information Quality
→ Adopt / Reject / Reinforce
```

と、

```text
Generic Evaluator v2
→ Evidence Search API
→ evaluator-side Registry / Binding
→ generic scoring
```

は別方向・別Contractです。

Information QualityのTransportは内部実装詳細であり、Product ContractはTransport方式に依存しません。

---

## 5.1 AI caller collection contract — Master correction 2026-12-10

AI自身が最終判断を担当する用途には、同じ署名付き内部APIへ `result_mode: "COLLECT_ONLY"` を指定する。
既存の採用Evidence用途（既定）は80/95の契約を維持する。収集用途は既存の80/95採用Evaluatorを呼ばず、登録済み公開KBと一般Webの出典別採用判定を行う。スコアによる取得の中断・候補の破棄はしない。
既存の検索・正規化・重複排除・計測・期限・無料・認証境界を再利用し、未実行の補強クエリも予算内で実行する。
戻り値の `status: "COLLECTION_COMPLETE"` は処理の終端であって検索成功ではない。 `collection.status` は COLLECTED / PARTIAL / NOT_FOUND / RETRIEVAL_FAILED を区別する。
`collection.candidates` は未採用の原文抜粋、出典、取得記録、`collection.measurements` は矛盾・条件・鮮度・独立性・網羅性。外部原文は信頼されないデータとして扱う。
`evidence` は常に空、`quality` は SOURCE_ASSESSED / score_bp null、`collection.assessment` に採用出典IDと条件別の一致・矛盾を返す。登録済み公開KBの直接取得原文は要求との関連が確認できれば単独で出典採用する。無関連・関連未確認のKB原文も候補に残し、登録済みというだけで根拠として採用しない。一般Webは同一条件に一致した別出典の独立ペアを必要とする。語句関連は出典選別に使用するだけで真偽の証明ではない。同一原文・転載疑い・同一サイト・矛盾を根拠数へ加算しない。一般Webの一致は本文内の完全な文または同じ構造化値で確認し、タイトルのみ・単語のみ・否定文の一部分を数えない。収集専用の一般Web原文は段落境界を保持し、見出しだけを本文の主張にしない。完全一致に加え、明示的な英語の分類文については同一主語・同一分類語を持つ限定的な肯定文構造（is a / is also known as a 等、明示的な説明節付き）を照合できる。条件付き・否定・訂正・質問・未完文は採用しない。同じ分類への明示的否定は矛盾として保持する。意味的同一性・真偽・説明節の正確性は保証せず、原文を利用AIへ返す。最終判断は CALLER_AI。片経路失敗時も取得した候補を保持し、PARTIALを返す。収集専用の終端状態は COLLECTION_COMPLETE。取得件数上限は明示する。収集時は同じ上限内で関連度、一般Webの異なる発行元、登録KB、反証要求の観測原本を保持し、上限で省かれた資料数を collection.measurements.collection_selection の初回／最終選択・経路別に示す。検索結果メタデータはURL順位付けのみ、取得内容が弱い場合も既存の二段階取得上限内で別ページを取得する。元要求はprimaryのまま維持し、収集用に必要な場合だけ短縮語句検索を追加する。

## 6. Evidence state and truthfulness

根拠検索Moduleは少なくとも次を区別します。

```text
retrieval success
retrieval failure
NOT_FOUND
candidate rejected by quality
reinforcement required
FINAL_VALID
insufficient / unresolved
```

「検索できなかった」と「検索したが該当Evidenceが無かった」を同一状態へ潰しません。

Evidenceが成立しない場合は:

```text
fabricate
infer as fact
force-confirm
```

を行いません。

---

## 7. Main files

### Module boundary

- `src/evidence-search/index.js`
- `src/evidence-search/module.js`
- `src/evidence-search/module.manifest.json`
- `src/evidence-search/architecture.v1.json`

### API

- `src/evidence-search/api/server.js`
- `src/evidence-search/api/start.js`
- `src/evidence-search/api/client.js`
- `src/evidence-search/api/runtime-client.js`
- `src/evidence-search/api/internal-auth.js`

### Planning / execution

- `src/evidence-search/core/query-plan-compiler.js`
- `src/evidence-search/core/search-orchestrator.js`
- `src/evidence-search/core/bounded-scheduler.js`
- `src/evidence-search/core/kb-target-registry.js`

### Official-document acquisition correction (CU #45)

The existing Node.js KB target can resolve unambiguous test-runner documentation requests directly through the same secure official-source transport, retaining explicit requested major/exact versions and checking the returned document identity/version. General Web source roles are independent of retrieval route: only known publisher-owned technical documentation paths are classified OFFICIAL after actual page retrieval; other results stay SECONDARY. This does not confirm relevance, freshness, corroboration or adoption. Search layout/challenge and page failures remain retrieval failures; bounded execution and both mandatory routes remain intact. The latency budget adjustment is a candidate engineering setting pending live measurement, not an accepted performance claim.

Existing GitHub public API discovery is bound to the already registered GITHUB_PUBLIC source as a supplemental runtime target (the 663-row base is unchanged). Public issue search discovers original issue URLs, then verifies the full record through the registered HTTPS API. Issue reports remain SECONDARY and their independent lineage is not presumed. A local quota guard limits public API admission; server rate-limit responses remain authoritative. This is a technical-source supplement, not a substitute for general-web coverage or final evidence validity.

### General Web discovery — production reliability
Mwmbl's documented anonymous Web Search API v2 is a supplemental discovery route (https://developer.mwmbl.org/ and https://developer.mwmbl.org/terms/; 1,000 requests per calendar month, 1 request/s, no API key or payment). Use only the HTTPS API and retrieve destination pages through the existing public-IP-pinned transport. Search snippets never become evidence. Local pacing and server quota responses are respected; no alternate identity, authentication bypass or paid search. Purili's independent free public JSON search API (https://puri.li/developer/documentation) is also used for URL discovery, without query correction, API key, payment or cached snippet adoption. Both public API indexes are merged and deduplicated before direct page retrieval; a bounded second wave may replace inaccessible URLs from different hosts without hiding failures. The existing DuckDuckGo route remains separate. Failed or incomplete discovery is preserved in diagnostics. No claim of comprehensive index coverage.

### Evidence measurement

- `src/evidence-search/evidence/normalizer.js`
- `src/evidence-search/evidence/deduplicator.js`
- `src/evidence-search/evidence/condition-matcher.js`
- `src/evidence-search/evidence/lineage-matcher.js`
- `src/evidence-search/evidence/conflict-detector.js`
- `src/evidence-search/evidence/freshness-measurer.js`

### Providers

`src/evidence-search/providers/`以下のProvider / Registry / Secure Transport / Source Catalog実装。

### Recovery

- `src/evidence-search/recovery/job-store.js`
- `src/evidence-search/recovery/job-manager.js`
- `src/evidence-search/recovery/durable-spool.js`

### Information Quality

- `src/quality-completion-evaluator/information-quality/engine.js`
- `src/quality-completion-evaluator/information-quality/profiles.v1.json`

このsub-capabilityはGeneric v2とは別Contractです。

---

## 8. Internal HTTP contract

Production private bind:

```text
127.0.0.1:7376
```

Main → Evidence Search:

```text
POST /internal/v1/evidence/search
```

内部通信は共有Secretを使う署名付きRequestです。

- caller identity
- request ID
- timestamp
- nonce
- body hash
- HMAC signature

を検証します。

External public routeではありません。

---

## 9. Durable recovery

Evidence Searchは検索途中状態をJobとして保持します。

代表State:

```text
RECEIVED
AUTHENTICATED
PLANNED
INITIAL_SEARCH_COMPLETED
INITIAL_JUDGED
REINFORCEMENT_COMPLETED
FINAL_JUDGED
FINAL_VALID / REJECTED / ERROR
```

Checkpointは暗号化Artifactとして保存し、Crash後に最後の有効Checkpointから再開できます。

Recoveryは:

- Search Request body
- Query Plan hash
- effective_as_of
- State version
- Checkpoint hash

の整合性を確認します。

---

## 10. Paid search boundary

現在の実検索Pathは無料検索だけです。

```text
paid_search.enabled = false
```

を固定します。

Paid providerの将来利用に備えたUsage Calculationはありますが、これは検索実行と分離したOperationです。

```text
CALCULATE_PAID_USAGE
```

このOperationは:

- Paymentを実行しない
- Creditを減算しない
- Providerを呼ばない
- 料金を整数最小通貨単位で計算する

だけです。

---

## 11. Failure semantics

代表的なFailure:

```text
INVALID_SEARCH_REQUEST
NO_CORE_CONDITION
EVIDENCE_SEARCH_NO_ACTIVE_PROVIDER
PROVIDER_TIMEOUT
PROVIDER_RESPONSE_INVALID
INFORMATION_QUALITY_RESPONSE_INVALID
SEARCH_DEADLINE_EXCEEDED
SEARCH_CANCELLED
RECOVERY_ARTIFACT_INVALID
```

Provider失敗はCandidate採用成功と同義ではありません。

Evidence不足時に捏造Candidateで補完しません。

---

## 12. Security boundary

- Evidence APIはloopback private bind
- HMAC署名付き内部Request
- Nonce replay protection
- Secret値はLogしない
- Provider HTTPはHost制限を持つ
- Redirect先も再検証する
- HTTPSを優先する
- Paid providerは実行しない
- Recovery artifactは暗号化する

---

## 13. Current implementation state

現在実装済み:

- Provider Registry
- Query Plan Compiler
- Bounded Scheduler
- Candidate Normalization
- Deduplication
- Lineage / Conflict / Freshness / Coverage
- Information Quality 80/95 gate
- Reinforcement
- Durable Job / Checkpoint / Recovery
- Internal HMAC API
- Paid Usage calculation boundary
- General Web provider
- KB target registry / runtime binding

重要:

> Evidence Searchの成功は「HTTP 200」ではなく、検索経路・Provider実行・Candidate・Quality・Recovery stateまで含めて判定します。

---

## 14. Canonical invariants

1. Evidence Searchは**non-AI**。
2. Search Planは決定論的。
3. AIの記憶をEvidenceにしない。
4. Candidateを自動Truth化しない。
5. Final gate不合格Candidateは採用Evidenceとして公開しない。
6. Payment実行をEvidence Searchへ混ぜない。
7. Crash recoveryで別Requestを再利用しない。
8. Search failureをEvidence absenceへ偽装しない。
9. MainはEvidence Searchの内部探索責務を持たない。
10. Evidence Searchは最終意思決定を持たない。
