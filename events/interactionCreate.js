const {
  Events,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ActionRowBuilder,
} = require('discord.js');
const players = require('../lib/players');
const panel = require('../lib/panel');
const store = require('../lib/store');
const {addToQueue, joinMember, NotInVoiceError} = require('../lib/playback');
const {replyTemp} = require('../lib/util');

module.exports = {
  name: Events.InteractionCreate,
  async execute(interaction) {
    if (interaction.isChatInputCommand()) {
      const command = interaction.client.commands.get(interaction.commandName);
      if (!command) return;
      try {
        await command.execute(interaction);
      } catch (err) {
        console.error(`Command /${interaction.commandName} failed:`, err);
        const payload = {content: '⚠️ Something went wrong.', flags: MessageFlags.Ephemeral};
        if (interaction.deferred || interaction.replied) {
          await interaction.followUp(payload).catch(() => {
          });
        } else {
          await interaction.reply(payload).catch(() => {
          });
        }
      }
      return;
    }

    if (interaction.isModalSubmit() && interaction.customId === 'music_add_modal') {
      await handleAddModal(interaction);
      return;
    }

    if (
      interaction.isStringSelectMenu() &&
      (interaction.customId === 'music_jump' || interaction.customId === 'music_hist')
    ) {
      const player = players.get(interaction.guildId);
      const parts = (interaction.values[0] || '').split(':');
      const source = parts[0];
      const pos = parseInt(parts[1], 10);
      const id = parts.slice(2).join(':');

      let track = null;
      if (player && source === 'q') {
        track =
          player.queue[pos] && player.queue[pos].id === id
            ? player.queue[pos]
            : player.queue.find((t) => t.id === id);
      } else if (player && source === 'p') {
        track =
          player.played[pos] && player.played[pos].id === id
            ? player.played[pos]
            : player.played.find((t) => t.id === id);
      }

      await interaction.deferUpdate().catch(() => {
      });
      if (!track) {
        await panel.refreshGuild(interaction.client, interaction.guildId).catch(() => {
        });
        return;
      }
      if (!(await joinVoice(interaction))) return;
      if (source === 'q' && player.queue.includes(track)) {
        player.queue.splice(player.queue.indexOf(track), 1);
      }
      player.playTrackNow(track);
      return;
    }

    if (interaction.isStringSelectMenu() && interaction.customId === 'music_fav') {
      const value = interaction.values[0] || '';
      const id = value.slice(value.indexOf(':') + 1);
      const favorite = store.getFavorites(interaction.guildId).find((f) => f.id === id);
      await interaction.deferUpdate().catch(() => {
      });
      if (!favorite) {
        await panel.refreshGuild(interaction.client, interaction.guildId).catch(() => {
        });
        return;
      }
      try {
        await addToQueue({
          guild: interaction.guild,
          client: interaction.client,
          member: interaction.member,
          query: favorite.url,
        });
      } catch (err) {
        const msg =
          err instanceof NotInVoiceError ? 'Join a voice channel first.' : 'Could not play that.';
        await panel.refreshGuild(interaction.client, interaction.guildId).catch(() => {
        });
        await interaction.followUp({content: `⚠️ ${msg}`, flags: MessageFlags.Ephemeral}).catch(() => {
        });
      }
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('music_')) {
      await handleButton(interaction);
    }
  },
};

async function handleButton(interaction) {
  const action = interaction.customId.slice('music_'.length);

  if (action === 'add') {
    const modal = new ModalBuilder().setCustomId('music_add_modal').setTitle('Add a song');
    const input = new TextInputBuilder()
      .setCustomId('query')
      .setLabel('Song name or YouTube link')
      .setStyle(TextInputStyle.Short)
      .setPlaceholder('Search a song or paste a YouTube link')
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    return interaction.showModal(modal);
  }

  if (action === 'autoplay') {
    const p = players.getOrCreate(interaction.guild, interaction.client);
    p.toggleAutoplay();
    return interaction.deferUpdate().catch(() => {
    });
  }

  if (action === 'shuffle') {
    const p = players.getOrCreate(interaction.guild, interaction.client);
    p.toggleShuffle();
    return interaction.deferUpdate().catch(() => {
    });
  }

  const player = players.get(interaction.guildId);

  if (action === 'back') {
    if (!player || !player.played.length) return replyTemp(interaction, '⚠️ No previous song.');
    await interaction.deferUpdate().catch(() => {
    });
    if (await joinVoice(interaction)) player.previous();
    return;
  }

  if (!player || !player.current) {
    return replyTemp(interaction, '⚠️ Nothing is playing.');
  }

  switch (action) {
    case 'pause':
      player.togglePause();
      player.updatePanel();
      break;
    case 'skip':
      player.skip();
      break;
    case 'stop':
      player.stop();
      break;
    case 'loop':
      player.cycleLoop();
      break;
    case 'favorite':
      player.toggleFavorite();
      break;
    default:
      break;
  }

  await interaction.deferUpdate().catch(() => {
  });
}

async function joinVoice(interaction) {
  try {
    return joinMember({
      guild: interaction.guild,
      client: interaction.client,
      member: interaction.member,
    });
  } catch (err) {
    if (!(err instanceof NotInVoiceError)) throw err;
    await interaction.followUp({content: `⚠️ ${err.message}`, flags: MessageFlags.Ephemeral}).catch(() => {
    });
    return null;
  }
}

async function handleAddModal(interaction) {
  const query = interaction.fields.getTextInputValue('query');
  await interaction.deferReply({flags: MessageFlags.Ephemeral});
  try {
    const result = await addToQueue({
      guild: interaction.guild,
      client: interaction.client,
      member: interaction.member,
      query,
    });
    const content = result.playlist
      ? `➕ Added **${result.count}** songs from the playlist.`
      : `${result.playingNow ? '🎶 Now playing' : '➕ Added to queue'}: **${result.track.title}**`;
    await interaction.editReply({content});
  } catch (err) {
    const msg =
      err instanceof NotInVoiceError ? err.message : `Could not play that: ${err.message}`;
    await interaction.editReply({content: `⚠️ ${msg}`});
  }

  setTimeout(() => interaction.deleteReply().catch(() => {
  }), 5000);
}
