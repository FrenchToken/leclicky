// Voice tool definitions & strict argument parsers for Live Visual Studio v2.
// Schemas are derived directly from @leclicky/core/visual wire contracts.

import {
  VISUAL_LIMITS,
  validateVisualBrief,
  validateVisualCommand,
  type ValidationResult,
  type VisualBrief,
  type VisualCommand,
} from '@leclicky/core/visual';
import type { ToolSpec } from '@leclicky/core/contracts';

export const VISUAL_DIRECTOR_TOOL_NAMES = new Set<string>([
  'request_whiteboard_visual',
  'whiteboard_control',
]);

export const VISUAL_DIRECTOR_TOOLS: ToolSpec[] = [
  {
    name: 'request_whiteboard_visual',
    description:
      'Lance en parallèle la génération d’un visuel riche sur la Page blanche (schéma animé flow, scène 3D interactive ou sandbox interactive avec sliders) par le modèle visuel expert pendant que tu expliques immédiatement le premier fait concret sans aucun remplissage.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: `Titre court du visuel (max ${VISUAL_LIMITS.maxTitleChars} caractères).`,
        },
        firstFact: {
          type: 'string',
          description: `Premier fait concret et substantiel affiché immédiatement pendant la génération (max ${VISUAL_LIMITS.maxFirstFactChars} caractères). Exemple : « L’erreur en sortie fournit le gradient de la dernière couche. »`,
        },
        goal: {
          type: 'string',
          description: `Objectif pédagogique précis du visuel à générer (concepts, relations, paramètres interactifs ou géométrie, max ${VISUAL_LIMITS.maxGoalChars} caractères).`,
        },
        prefer: {
          type: 'string',
          enum: ['auto', 'sketch', 'flow', '3d', 'sandbox'],
          description: 'Type de visuel souhaité : sketch (planche dessinée main style Little Bit Better : story, tableau comparatif ou split avant/après — PRIORITAIRE pour expliquer et comparer), flow (schéma animé), 3d (scène 3D manipulable), sandbox (simulateur interactif sliders/toggles), ou auto.',
        },
      },
      required: ['title', 'firstFact', 'goal', 'prefer'],
      additionalProperties: false,
    },
  },
  {
    name: 'whiteboard_control',
    description:
      'Pilote EN LIVE le visuel actif sur la Page blanche pendant que tu parles (sans interrompre ta voix) : changer d’étape d’un flow, focaliser/pivoter une scène 3D, ajuster un slider/étape d’une sandbox, ou tracer un trait/annotation live (ink).',
    parameters: {
      type: 'object',
      properties: {
        blockId: {
          type: 'string',
          description: 'ID explicite du bloc (ex: wb_2). Si omis, cible le bloc visible compatible le plus récent.',
        },
        kind: {
          type: 'string',
          enum: ['sketch', 'flow', '3d', 'ink', 'sandbox'],
          description: 'Catégorie de commande visuelle.',
        },
        command: {
          type: 'object',
          description:
            'Commande typée selon kind — sketch: {op:"addBeat",beat:{id,title,caption?,icon?,badge?,accent?,highlight?,arrowLabel?}}|{op:"addRow",cells:[...],badge?,highlight?}|{op:"setCallout",text}|{op:"next"|"prev"|"play"|"pause"|"replay"|"revealAll"}|{op:"focus",index:number|null}; flow: {op:"focus",index:number|null}|{op:"next"|"prev"|"pause"|"replay"}|{op:"play",intervalMs?:number}; 3d: {op:"focus",objectId}|{op:"highlight",objectIds:string[]}|{op:"orbit",yaw,pitch,zoom?}|{op:"preset",index}|{op:"autoRotate",enabled}; ink: {op:"stroke"|"append",id,points:[[x,y],...]}|{op:"annotate",id,at:[x,y],text}|{op:"clear",id?}; sandbox: {op:"setState",id,value}|{op:"highlight",id:string|null}|{op:"step",index}.',
        },
      },
      required: ['kind', 'command'],
      additionalProperties: false,
    },
  },
];

export function parseVisualBriefToolArgs(args: unknown): ValidationResult<VisualBrief> {
  return validateVisualBrief(args);
}

export function parseVisualControlToolArgs(
  args: unknown,
): ValidationResult<{ blockId?: string; command: VisualCommand }> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { ok: false, error: 'whiteboard_control arguments must be an object' };
  }
  const rec = args as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k !== 'blockId' && k !== 'kind' && k !== 'command') {
      return { ok: false, error: `whiteboard_control: unknown key "${k}"` };
    }
  }
  let blockId: string | undefined;
  if (rec.blockId !== undefined) {
    if (typeof rec.blockId !== 'string' || !rec.blockId.trim()) {
      return { ok: false, error: 'whiteboard_control.blockId must be a non-empty string' };
    }
    blockId = rec.blockId.trim();
  }
  const cmdRes = validateVisualCommand({ kind: rec.kind, command: rec.command });
  if (!cmdRes.ok) return cmdRes;
  return {
    ok: true,
    value: {
      ...(blockId !== undefined ? { blockId } : {}),
      command: cmdRes.value,
    },
  };
}
