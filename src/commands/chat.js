import { config } from '../config.js';
import { buildSessionNote, detectTaskFromChannel } from '../handlers/context.js';
import { runLlmInteraction } from '../handlers/llmInteraction.js';
import { buildAltairTools, createAltairToolHandler } from '../handlers/tools.js';
import { buildCodeFilePromptInstruction, isCodeFileRequest, isCodeRevisionFollowUp } from '../services/codeFiles.js';
import { resolveServerMentionPlan } from '../services/memberMentions.js';
import { getTaskMeta } from '../services/prompt.js';
import { getSession } from '../services/session.js';
import { addAttachmentOption, addTextOption, collectAttachment, createSlash, interactionHeader, readText } from './shared.js';

const data = createSlash('chat', 'Bicara langsung dengan Altair tentang topik apa saja');
addTextOption(data, { name: 'pesan', description: 'Pertanyaan atau hal yang ingin didiskusikan', required: true });
addAttachmentOption(data, { name: 'gambar', description: 'Gambar referensi atau draft pendukung' });

export const chatCommand = {
  data,

  async execute(interaction, deps = {}) {
    await runLlmInteraction(interaction, {
      deps,
      label: '/chat',
      buildRequest: async () => {
        const message = readText(interaction, 'pesan', true);
        const attachment = await collectAttachment(interaction.options.getAttachment('gambar'));

        // Jika ada gambar dan channel-nya adalah channel task, QC otomatis memakai aturan task tersebut
        const taskKey = attachment.images.length > 0 ? detectTaskFromChannel(interaction.channel) : null;
        const meta = getTaskMeta(taskKey);

        const lines = [interactionHeader(interaction)];
        if (meta) lines.push(`[TASK KHUSUS: ${meta.name}]`);
        if (attachment.metadataBlock) lines.push(attachment.metadataBlock);
        const mentionPlan = await resolveServerMentionPlan({
          interaction,
          userText: message,
          searchMembers: deps.searchMembers,
          fetchMember: deps.fetchMember,
        });
        if (mentionPlan.promptBlock) lines.push(mentionPlan.promptBlock);
        const isDirectCodeRequest = !taskKey && isCodeFileRequest(message);
        const isCodeRevision = !taskKey && !isDirectCodeRequest && isCodeRevisionFollowUp(message, {
          sessionMessages: getSession(interaction.guildId, interaction.channelId, interaction.user.id),
        });
        const wantsCodeFile = isDirectCodeRequest || isCodeRevision;
        if (wantsCodeFile) lines.push(buildCodeFilePromptInstruction({ isRevision: isCodeRevision }));
        lines.push(`[PESAN]:\n${message}`);

        return {
          taskKey,
          promptText: lines.join('\n\n'),
          userMessage: message,
          images: attachment.images,
          imageRefs: attachment.imageRefs,
          warnings: attachment.warnings,
          sessionNote: buildSessionNote('[/chat]', [['pesan', message]], attachment.images),
          title: meta?.name ?? null,
          mentionPlan,
          forceCodeFile: wantsCodeFile,
          tools: buildAltairTools({
            includeImageSearch: !wantsCodeFile,
            includeImageGen: !wantsCodeFile,
            includeGif: !wantsCodeFile,
            includeCodeFile: true,
            includeAntigravity: wantsCodeFile ? false : (deps.antigravityEnabled ?? config.antigravityEnabled),
          }),
          toolHandler: createAltairToolHandler({
            maxUploadBytes: Number(interaction.guild?.maximumUploadLimit) || config.imageSearchMaxUploadBytes,
            taskKey,
            requesterId: interaction.user?.id ?? null,
            referenceImages: attachment.images.slice(0, 2),
            deps,
          }),
        };
      },
    });
  },
};
