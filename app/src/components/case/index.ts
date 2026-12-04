// Case and Sources internals (build plan §3.4, A2).
import './case.css';

export { CaseOutputPanel, OutputText } from './CaseOutputPanel';
export { CheckList } from './CheckList';
export { JudgeBlock } from './JudgeBlock';
export { Collapsible } from './Collapsible';
export { Conversation, BenchContext } from './Conversation';
export { StrataDiff } from './StrataDiff';
export { strataRows, largestShift, type StrataRow } from './strata';
export { diffText, tokenize, type Seg, type TextDiff } from './textDiff';
export { formatOutput, comparable, promptRules, type Formatted } from './formatOutput';
export { outcomeWord, outcomeScore, fmtScore, checkResults, stratumWeight, strataCounts, type Outcome, type CheckResult } from './outcome';
