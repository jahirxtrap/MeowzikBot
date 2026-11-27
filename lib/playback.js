const players = require('./players');
const {resolveTrack, isPlaylistUrl, normalizeQuery, resolvePlaylist} = require('./youtube');

class NotInVoiceError extends Error {
}

function joinMember({guild, client, member}) {
  const voiceChannel = member.voice && member.voice.channel;
  if (!voiceChannel) {
    throw new NotInVoiceError('You must join a voice channel first.');
  }

  const player = players.getOrCreate(guild, client);
  player.connect(voiceChannel);
  return player;
}

async function addToQueue({guild, client, member, query}) {
  const player = joinMember({guild, client, member});
  const requestedBy = member.displayName || member.user.username;
  const target = await normalizeQuery(query);

  if (isPlaylistUrl(target)) {
    const tracks = await resolvePlaylist(target, requestedBy);
    if (!tracks.length) {
      throw new Error('That playlist is empty or unavailable.');
    }
    player.enqueueMany(tracks);
    return {playlist: true, count: tracks.length, track: tracks[0]};
  }

  const track = await resolveTrack(target, requestedBy);
  player.enqueue(track);
  const playingNow = player.current === track;
  return {playlist: false, track, playingNow};
}

module.exports = {addToQueue, joinMember, NotInVoiceError};
