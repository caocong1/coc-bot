/**

 * 掷骰命令：.r / .rd（两者完全等价）

 *

 * 支持格式：

 *  .r / .rd           默认骰（用户 .set 设置，默认 1d100）

 *  .r 偷吃零食         附带描述文案

 *  .r 3d6+2 / .r20    表达式

 *  .r 3#1d6           多轮

 *  .rb2               奖励骰

 *  .rp                惩罚骰

 *  .rh                暗骰（结果私聊）

 *  .r 3d6k2           取最高

 */



import type { CommandHandler, CommandContext, CommandResult } from '../CommandRegistry';

import type { ParsedCommand } from '../CommandParser';

import type { UserSettingsStore } from '../../storage/UserSettingsStore';

import { roll, rollBonus, rollPenalty, rollMultiple } from '../../rules/dice/DiceEngine';

import { formatRollDisplay, normalizeDiceExpression } from '../../rules/dice/RollFormatter';

import {

  extractDiceExpr,

  extractReason,

  formatBonusRollMessage,

  formatMultiRollMessage,

  formatSimpleRollMessage,

  rollSpeakerName,

} from './rollCommandShared';



export class DiceCommand implements CommandHandler {

  name = 'r';

  aliases = ['roll', 'dice', 'rb', 'rp', 'rh', 'rd'];

  description = '掷骰：.r / .rd 偷吃零食 / .r3d6+2 / .r 3#1d6 / .rb2 / .rp / .rh';



  constructor(private readonly settings?: UserSettingsStore) {}



  async handle(ctx: CommandContext, cmd: ParsedCommand): Promise<CommandResult> {

    const isHidden = cmd.name === 'rh';

    const defaultFaces = this.settings?.getDefaultDice(ctx.userId) ?? 100;

    const defaultExpr = `1d${defaultFaces}`;



    const name = rollSpeakerName(ctx);

    const reason = extractReason(cmd.args);

    const diceExpr = normalizeDiceExpression(extractDiceExpr(cmd.args) || defaultExpr);



    let text: string;



    if (cmd.bonus) {

      const r = rollBonus(cmd.bonus);

      text = formatBonusRollMessage(name, `奖励骰×${cmd.bonus}`, r, reason);

    } else if (cmd.penalty) {

      const r = rollPenalty(cmd.penalty);

      text = formatBonusRollMessage(name, `惩罚骰×${cmd.penalty}`, r, reason);

    } else if (cmd.repeat && cmd.repeat > 1) {

      const results = rollMultiple(diceExpr, Math.min(cmd.repeat, 10));

      text = formatMultiRollMessage(name, diceExpr, cmd.repeat, results, reason);

    } else {

      const r = roll(diceExpr);

      text = formatSimpleRollMessage(name, formatRollDisplay(r), reason);

    }



    if (isHidden) {

      return {

        text,

        private: true,

        publicHint: `${name} 进行了一次暗骰。`,

      };

    }



    return { text };

  }

}


