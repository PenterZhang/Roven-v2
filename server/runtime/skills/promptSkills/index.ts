import type { PromptSkill } from '../types.js'
import { ataAnswerProtocolSkill } from './ataAnswerProtocol.js'
import { ataEvidenceAnswerSkill } from './ataEvidenceAnswer.js'
import { coreGroundingSkill } from './coreGrounding.js'
import { diffOutputSkill } from './diffOutput.js'
import { diffRejectionRepairSkill } from './diffRejectionRepair.js'
import { editContextSkill } from './editContext.js'
import { lookupSymbolSkill } from './lookupSymbol.js'
import { projectContextSkill } from './projectContext.js'

export const defaultPromptSkills: PromptSkill[] = [
  coreGroundingSkill,
  projectContextSkill,
  editContextSkill,
  lookupSymbolSkill,
  ataAnswerProtocolSkill,
  ataEvidenceAnswerSkill,
  diffRejectionRepairSkill,
  diffOutputSkill,
]
