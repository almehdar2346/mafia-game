require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const bcrypt = require('bcryptjs');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// تهيئة عميل Supabase
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;
let supabase = null;

if (supabaseUrl && supabaseKey && supabaseKey !== 'YOUR_ANON_KEY') {
  supabase = createClient(supabaseUrl, supabaseKey);
  console.log('Supabase Database Connected successfully.');
} else {
  console.warn('Supabase not connected. Please provide valid SUPABASE_KEY in .env file.');
}

// تخزين الغرف في الذاكرة
const rooms = {};

// دالة لتوليد رمز غرفة عشوائي مكون من 4 أرقام
function generateRoomId() {
  let roomId;
  do {
    roomId = Math.floor(1000 + Math.random() * 9000).toString();
  } while (rooms[roomId]);
  return roomId;
}

// دالة لتوزيع الأدوار تلقائياً
function distributeRoles(players, customMafiaCount, enableSheikh) {
  const count = players.length;
  let mafiaCount = customMafiaCount !== undefined ? customMafiaCount : 1;
  let doctorCount = 1;
  let shayebCount = 1;
  let sheikhCount = enableSheikh ? 1 : 0;

  if (customMafiaCount === undefined) {
    if (count >= 12) mafiaCount = 4;
    else if (count >= 9) mafiaCount = 3;
    else if (count >= 6) mafiaCount = 2;
    else mafiaCount = 1;
  }

  const specialRolesTotal = mafiaCount + doctorCount + shayebCount + sheikhCount;
  if (specialRolesTotal > count) {
    mafiaCount = Math.max(1, count - 3);
    sheikhCount = 0;
  }

  const rolePool = [];
  for (let i = 0; i < mafiaCount; i++) rolePool.push('mafia');
  for (let i = 0; i < doctorCount; i++) rolePool.push('doctor');
  for (let i = 0; i < shayebCount; i++) rolePool.push('shayeb');
  for (let i = 0; i < sheikhCount; i++) rolePool.push('sheikh');

  const citizenCount = count - rolePool.length;
  for (let i = 0; i < citizenCount; i++) rolePool.push('citizen');

  for (let i = rolePool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rolePool[i], rolePool[j]] = [rolePool[j], rolePool[i]];
  }

  players.forEach((player, idx) => {
    player.role = rolePool[idx];
    player.isAlive = true;
    player.deathReason = null;
  });
}

// دالة فحص شروط الفوز
function checkWinConditions(room) {
  const alivePlayers = room.players.filter(p => p.isAlive);
  const mafiaCount = alivePlayers.filter(p => p.role === 'mafia').length;
  const citizenCount = alivePlayers.filter(p => p.role !== 'mafia').length;

  if (mafiaCount === 0) return 'citizens';
  if (mafiaCount >= citizenCount) return 'mafia';
  return null;
}

// دالة لتحديث إحصائيات اللاعبين في قاعدة البيانات عند نهاية الجولة
async function updatePlayersStatsInDatabase(players, winner) {
  if (!supabase) return;

  const winningRole = winner; // 'mafia' or 'citizens'
  const updates = players.map(async (player) => {
    try {
      const isWinner = (winningRole === 'mafia' && player.role === 'mafia') ||
                       (winningRole === 'citizens' && player.role !== 'mafia');

      // استعلام جلب الإحصائيات الحالية للاعب
      const { data, error } = await supabase
        .from('users')
        .select('wins, losses')
        .eq('id', player.id);

      if (error) throw error;

      if (data && data.length > 0) {
        const currentWins = data[0].wins || 0;
        const currentLosses = data[0].losses || 0;

        // تحديث الحقول بزيادة الفوز أو الخسارة
        await supabase
          .from('users')
          .update({
            wins: isWinner ? currentWins + 1 : currentWins,
            losses: isWinner ? currentLosses : currentLosses + 1
          })
          .eq('id', player.id);
      }
    } catch (err) {
      console.error(`Failed to update database stats for player ${player.name}:`, err.message);
    }
  });

  await Promise.all(updates);
  console.log('Database stats updated for all participating players.');
}

// مسارات واجهة برمجة التطبيقات (API Routes) للمصادقة ولوحة الصدارة

// 1. تسجيل حساب جديد
app.post('/api/auth/register', async (req, res) => {
  const { username, password } = req.body;
  if (!supabase) return res.status(503).json({ error: 'قاعدة البيانات غير متصلة!' });

  try {
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const { data, error } = await supabase
      .from('users')
      .insert([{ username, password_hash: passwordHash, is_guest: false }])
      .select();

    if (error) {
      if (error.code === '23505') {
        return res.status(400).json({ error: 'اسم المستخدم مسجل مسبقاً! الرجاء اختيار اسم آخر.' });
      }
      return res.status(500).json({ error: error.message });
    }

    res.json({
      user: {
        id: data[0].id,
        username: data[0].username,
        is_guest: false,
        wins: 0,
        losses: 0
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. تسجيل دخول
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!supabase) return res.status(503).json({ error: 'قاعدة البيانات غير متصلة!' });

  try {
    const { data, error } = await supabase
      .from('users')
      .select('*')
      .eq('username', username)
      .eq('is_guest', false);

    if (error) return res.status(500).json({ error: error.message });
    if (!data || data.length === 0) {
      return res.status(400).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة!' });
    }

    const user = data[0];
    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(400).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة!' });
    }

    res.json({
      user: {
        id: user.id,
        username: user.username,
        is_guest: false,
        wins: user.wins || 0,
        losses: user.losses || 0
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. الدخول كضيف
app.post('/api/auth/guest', async (req, res) => {
  const { username } = req.body;
  if (!supabase) {
    // كحل بديل في حال عدم وجود داتا بيس، نرجع معرّف عشوائي
    const guestId = 'g_' + Math.random().toString(36).substring(2, 10);
    return res.json({ user: { id: guestId, username, is_guest: true, wins: 0, losses: 0 } });
  }

  try {
    // التأكد من أن الاسم غير محجوز للاعب مسجل
    const { data: extUser, error: checkError } = await supabase
      .from('users')
      .select('id')
      .eq('username', username)
      .eq('is_guest', false);

    if (checkError) return res.status(500).json({ error: checkError.message });
    if (extUser && extUser.length > 0) {
      return res.status(400).json({ error: 'هذا الاسم محجوز لحساب مسجل مسبقاً! الرجاء اختيار اسم آخر.' });
    }

    // إدراج الضيف أو استدعاء حساب الضيف الحالي
    const { data, error } = await supabase
      .from('users')
      .insert([{ username, is_guest: true }])
      .select();

    if (error) {
      // إذا كان مسجلاً كضيف مسبقاً، نجلبه مباشرة
      const { data: extGuest } = await supabase
        .from('users')
        .select('*')
        .eq('username', username)
        .eq('is_guest', true);

      if (extGuest && extGuest.length > 0) {
        return res.json({
          user: {
            id: extGuest[0].id,
            username: extGuest[0].username,
            is_guest: true,
            wins: extGuest[0].wins || 0,
            losses: extGuest[0].losses || 0
          }
        });
      }
      return res.status(500).json({ error: error.message });
    }

    res.json({
      user: {
        id: data[0].id,
        username: data[0].username,
        is_guest: true,
        wins: 0,
        losses: 0
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. جلب متصدري اللعبة (Leaderboard)
app.get('/api/leaderboard', async (req, res) => {
  if (!supabase) return res.json({ leaderboard: [] });

  try {
    const { data, error } = await supabase
      .from('users')
      .select('username, wins, losses')
      .eq('is_guest', false)
      .order('wins', { ascending: false })
      .limit(10);

    if (error) return res.status(500).json({ error: error.message });
    res.json({ leaderboard: data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ربط Socket.io
io.on('connection', (socket) => {
  // 1. إنشاء غرفة
  socket.on('create_room', ({ hostName, playerId }) => {
    const roomId = generateRoomId();
    rooms[roomId] = {
      roomId,
      hostId: socket.id,
      status: 'lobby',
      settings: {
        timerDuration: 60,
        nightTimer: 20,
        sheikhAlQabilaEnabled: true,
        audioMode: 'host',
        customMafiaCount: undefined
      },
      players: [
        {
          id: playerId,
          socketId: socket.id,
          name: hostName,
          role: 'citizen',
          isAlive: true,
          isHost: true,
          deathReason: null
        }
      ],
      gameState: {
        round: 0,
        phase: 'lobby',
        timerLeft: 0,
        votes: {},
        nightActions: { killed: null, saved: null, checked: null },
        winner: null,
        announcement: '',
        sheikhTargetPending: false
      }
    };

    socket.join(roomId);
    socket.emit('room_created', { roomId, room: rooms[roomId] });
  });

  // 2. انضمام لغرفة
  socket.on('join_room', ({ roomId, playerName, playerId }) => {
    const room = rooms[roomId];
    if (!room) {
      socket.emit('error_message', 'الغرفة غير موجودة!');
      return;
    }
    if (room.status !== 'lobby') {
      socket.emit('error_message', 'اللعبة بدأت بالفعل في هذه الغرفة!');
      return;
    }

    const existingPlayer = room.players.find(p => p.id === playerId);
    if (existingPlayer) {
      existingPlayer.socketId = socket.id;
      existingPlayer.name = playerName;
    } else {
      room.players.push({
        id: playerId,
        socketId: socket.id,
        name: playerName,
        role: 'citizen',
        isAlive: true,
        isHost: false,
        deathReason: null
      });
    }

    socket.join(roomId);
    io.to(roomId).emit('room_updated', room);
  });

  // 3. تحديث الإعدادات
  socket.on('update_settings', ({ roomId, settings }) => {
    const room = rooms[roomId];
    if (room && socket.id === room.hostId) {
      room.settings = { ...room.settings, ...settings };
      io.to(roomId).emit('room_updated', room);
    }
  });

  // 4. بدء اللعبة
  socket.on('start_game', ({ roomId }) => {
    const room = rooms[roomId];
    if (!room || socket.id !== room.hostId) return;

    if (room.players.length < 4) {
      socket.emit('error_message', 'يجب أن يكون عدد اللاعبين 4 على الأقل لبدء اللعبة!');
      return;
    }

    room.status = 'game';
    distributeRoles(room.players, room.settings.customMafiaCount, room.settings.sheikhAlQabilaEnabled);
    room.gameState.round = 1;
    room.gameState.winner = null;
    room.gameState.announcement = 'بدأت اللعبة! حظاً موفقاً للجميع.';
    
    startNightPhase(roomId);
  });

  // 5. إجراءات الليل
  socket.on('night_action', ({ roomId, action, targetId }) => {
    const room = rooms[roomId];
    if (!room || room.status !== 'game') return;

    const player = room.players.find(p => p.socketId === socket.id && p.isAlive);
    if (!player) return;

    const currentPhase = room.gameState.phase;
    const actions = room.gameState.nightActions;

    if (player.role === 'mafia' && currentPhase === 'night_mafia') {
      actions.killed = targetId;
      const mafiaPlayers = room.players.filter(p => p.role === 'mafia' && p.isAlive);
      mafiaPlayers.forEach(m => {
        io.to(m.socketId).emit('mafia_target_sync', targetId);
      });
    } else if (player.role === 'doctor' && currentPhase === 'night_doctor') {
      actions.saved = targetId;
    } else if (player.role === 'shayeb' && currentPhase === 'night_shayeb') {
      const target = room.players.find(p => p.id === targetId);
      if (target) {
        const isMafia = target.role === 'mafia';
        actions.checked = { targetId, isMafia };
        socket.emit('shayeb_reveal_result', { targetName: target.name, isMafia });
      }
    }
  });

  socket.on('confirm_night_action', ({ roomId }) => {
    const room = rooms[roomId];
    if (!room) return;
    nextNightStep(roomId);
  });

  // 6. تصويت النهار (Skip / Vote)
  socket.on('submit_skip_vote_choice', ({ roomId, choice, playerId }) => {
    const room = rooms[roomId];
    if (!room || room.gameState.phase !== 'day_skip_vote_choice') return;

    room.gameState.votes[playerId] = choice;

    const alivePlayers = room.players.filter(p => p.isAlive);
    const totalVotes = Object.keys(room.gameState.votes).length;

    io.to(roomId).emit('skip_vote_updated', room.gameState.votes);

    if (totalVotes >= alivePlayers.length) {
      let skips = 0;
      let votes = 0;
      Object.values(room.gameState.votes).forEach(v => {
        if (v === 'skip') skips++;
        if (v === 'vote') votes++;
      });

      room.gameState.votes = {};

      if (votes > skips) {
        startDayVotingPhase(roomId);
      } else {
        room.gameState.announcement = 'اتفق الأغلبية على تخطي تصويت النهار اليوم. العودة لليل.';
        io.to(roomId).emit('announcement_trigger', {
          text: room.gameState.announcement,
          type: 'skip'
        });
        setTimeout(() => {
          room.gameState.round++;
          startNightPhase(roomId);
        }, 4000);
      }
    }
  });

  // 7. تصويت الاستبعاد
  socket.on('submit_lynch_vote', ({ roomId, suspectId, playerId }) => {
    const room = rooms[roomId];
    if (!room || room.gameState.phase !== 'day_voting') return;

    room.gameState.votes[playerId] = suspectId;

    const alivePlayers = room.players.filter(p => p.isAlive);
    const totalVotes = Object.keys(room.gameState.votes).length;

    io.to(roomId).emit('lynch_votes_updated', room.gameState.votes);

    if (totalVotes >= alivePlayers.length) {
      processLynchResults(roomId);
    }
  });

  // 8. انتقام شيخ القبيلة
  socket.on('sheikh_retaliate', ({ roomId, targetId }) => {
    const room = rooms[roomId];
    if (!room || room.gameState.phase !== 'day_sheikh_retaliation') return;

    const target = room.players.find(p => p.id === targetId);
    if (target && target.isAlive) {
      target.isAlive = false;
      target.deathReason = 'dragged';
      
      room.gameState.announcement = `مات شيخ القبيلة، ولكنه سحب معه اللاعب [${target.name}] إلى القبر!`;
      room.gameState.sheikhTargetPending = false;

      io.to(roomId).emit('announcement_trigger', {
        text: room.gameState.announcement,
        type: 'dragged'
      });

      setTimeout(() => {
        const winner = checkWinConditions(room);
        if (winner) {
          endGame(roomId, winner);
        } else {
          room.gameState.round++;
          startNightPhase(roomId);
        }
      }, 5000);
    }
  });

  // 9. تخطي نقاش النهار
  socket.on('skip_discussion', ({ roomId }) => {
    const room = rooms[roomId];
    if (room && socket.id === room.hostId && room.gameState.phase === 'day_timer') {
      startSkipOrVotePhase(roomId);
    }
  });

  // 10. إعادة البدء
  socket.on('restart_game', ({ roomId }) => {
    const room = rooms[roomId];
    if (!room || socket.id !== room.hostId) return;

    room.status = 'lobby';
    room.gameState = {
      round: 0,
      phase: 'lobby',
      timerLeft: 0,
      votes: {},
      nightActions: { killed: null, saved: null, checked: null },
      winner: null,
      announcement: ''
    };
    room.players.forEach(p => {
      p.isAlive = true;
      p.role = 'citizen';
      p.deathReason = null;
    });

    io.to(roomId).emit('room_updated', room);
  });

  socket.on('disconnect', () => {
    for (const roomId in rooms) {
      const room = rooms[roomId];
      const playerIdx = room.players.findIndex(p => p.socketId === socket.id);
      
      if (playerIdx !== -1) {
        const player = room.players[playerIdx];
        
        if (player.isHost) {
          if (room.players.length > 1) {
            const newHost = room.players.find(p => p.socketId !== socket.id);
            if (newHost) {
              newHost.isHost = true;
              room.hostId = newHost.socketId;
            }
            room.players.splice(playerIdx, 1);
            io.to(roomId).emit('room_updated', room);
          } else {
            delete rooms[roomId];
          }
        } else {
          if (room.status === 'lobby') {
            room.players.splice(playerIdx, 1);
            io.to(roomId).emit('room_updated', room);
          } else {
            player.isAlive = false;
            player.deathReason = 'left';
            io.to(roomId).emit('room_updated', room);
            
            const winner = checkWinConditions(room);
            if (winner) endGame(roomId, winner);
          }
        }
        break;
      }
    }
  });
});

// دالات التحكم بأطوار اللعبة الداخلية

function startNightPhase(roomId) {
  const room = rooms[roomId];
  room.gameState.phase = 'night_mafia';
  room.gameState.votes = {};
  room.gameState.nightActions = { killed: null, saved: null, checked: null };

  io.to(roomId).emit('game_phase_changed', {
    phase: 'night_mafia',
    announcement: 'الليل قد بدأ.. يرجى من الجميع إغلاق أعينهم. المافيا يستيقظون الآن ويختارون ضحيتهم.'
  });

  startNightTimer(roomId, room.settings.nightTimer, 'night_mafia');
}

let roomTimers = {};

function startNightTimer(roomId, seconds, currentPhase) {
  const room = rooms[roomId];
  if (!room) return;

  if (roomTimers[roomId]) clearInterval(roomTimers[roomId]);

  let timeLeft = seconds;
  room.gameState.timerLeft = timeLeft;
  io.to(roomId).emit('timer_updated', timeLeft);

  roomTimers[roomId] = setInterval(() => {
    timeLeft--;
    room.gameState.timerLeft = timeLeft;
    io.to(roomId).emit('timer_updated', timeLeft);

    if (timeLeft <= 0) {
      clearInterval(roomTimers[roomId]);
      nextNightStep(roomId);
    }
  }, 1000);
}

function nextNightStep(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  clearInterval(roomTimers[roomId]);
  const currentPhase = room.gameState.phase;

  if (currentPhase === 'night_mafia') {
    const hasDoctor = room.players.some(p => p.role === 'doctor' && p.isAlive);
    if (hasDoctor) {
      room.gameState.phase = 'night_doctor';
      io.to(roomId).emit('game_phase_changed', {
        phase: 'night_doctor',
        announcement: 'المافيا يغلقون أعينهم. الطبيب يستيقظ الآن ويختار من يريد حمايته.'
      });
      startNightTimer(roomId, room.settings.nightTimer, 'night_doctor');
    } else {
      room.gameState.phase = 'night_doctor';
      nextNightStep(roomId);
    }
  } else if (currentPhase === 'night_doctor') {
    const hasShayeb = room.players.some(p => p.role === 'shayeb' && p.isAlive);
    if (hasShayeb) {
      room.gameState.phase = 'night_shayeb';
      io.to(roomId).emit('game_phase_changed', {
        phase: 'night_shayeb',
        announcement: 'الطبيب يغلق عينيه. الشايب يستيقظ الآن ويكشف عن هوية أحد اللاعبين.'
      });
      startNightTimer(roomId, room.settings.nightTimer, 'night_shayeb');
    } else {
      room.gameState.phase = 'night_shayeb';
      nextNightStep(roomId);
    }
  } else if (currentPhase === 'night_shayeb') {
    revealNightResults(roomId);
  }
}

function revealNightResults(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  const actions = room.gameState.nightActions;
  let announcement = '';
  let killedPlayer = null;

  if (actions.killed) {
    if (actions.killed === actions.saved) {
      announcement = 'طلع النهار! لقد كان هناك هجوم ليلة أمس، ولكن الطبيب البطل نجح في إنقاذ الضحية! لم يمت أحد.';
    } else {
      killedPlayer = room.players.find(p => p.id === actions.killed);
      if (killedPlayer) {
        killedPlayer.isAlive = false;
        killedPlayer.deathReason = 'killed';
        announcement = `طلع النهار! للأسف، استيقظت المدينة على خبر حزين.. لقد تمت تصفية اللاعب [${killedPlayer.name}] من قبل المافيا.`;
      }
    }
  } else {
    announcement = 'طلع النهار! لم يحدث أي هجوم ليلة أمس، الجميع بأمان!';
  }

  room.gameState.phase = 'day_reveal';
  room.gameState.announcement = announcement;

  io.to(roomId).emit('game_phase_changed', {
    phase: 'day_reveal',
    announcement: announcement,
    killedId: killedPlayer ? killedPlayer.id : null
  });

  io.to(roomId).emit('announcement_trigger', {
    text: announcement,
    type: killedPlayer ? 'kill' : 'save'
  });

  setTimeout(() => {
    const winner = checkWinConditions(room);
    if (winner) {
      endGame(roomId, winner);
    } else {
      if (room.settings.timerDuration > 0) {
        startDiscussionTimer(roomId);
      } else {
        startSkipOrVotePhase(roomId);
      }
    }
  }, 7000);
}

function startDiscussionTimer(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  room.gameState.phase = 'day_timer';
  io.to(roomId).emit('game_phase_changed', {
    phase: 'day_timer',
    announcement: 'بدأ وقت النقاش والتحليل، تداولوا التهم فيما بينكم سرياً.'
  });

  let timeLeft = room.settings.timerDuration;
  room.gameState.timerLeft = timeLeft;
  io.to(roomId).emit('timer_updated', timeLeft);

  if (roomTimers[roomId]) clearInterval(roomTimers[roomId]);

  roomTimers[roomId] = setInterval(() => {
    timeLeft--;
    room.gameState.timerLeft = timeLeft;
    io.to(roomId).emit('timer_updated', timeLeft);

    if (timeLeft <= 0) {
      clearInterval(roomTimers[roomId]);
      startSkipOrVotePhase(roomId);
    }
  }, 1000);
}

function startSkipOrVotePhase(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  clearInterval(roomTimers[roomId]);
  room.gameState.phase = 'day_skip_vote_choice';
  room.gameState.votes = {};

  io.to(roomId).emit('game_phase_changed', {
    phase: 'day_skip_vote_choice',
    announcement: 'هل ترغبون في تخطي النهار (Skip) أم بدء التصويت على طرد لاعب (Vote)؟'
  });

  io.to(roomId).emit('announcement_trigger', {
    text: 'حددوا الآن خياركم من شاشات الجوال: هل تبغون تصويت أم سكيب؟',
    type: 'choice'
  });
}

function startDayVotingPhase(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  room.gameState.phase = 'day_voting';
  room.gameState.votes = {};

  io.to(roomId).emit('game_phase_changed', {
    phase: 'day_voting',
    announcement: 'بدأ التصويت الرسمي لاستبعاد مشتبه به. صوتوا على الشخص الذي تعتقدون أنه مافيا.'
  });

  io.to(roomId).emit('announcement_trigger', {
    text: 'ابدأوا بالتصويت الآن على الشخص المشتبه به.',
    type: 'vote_start'
  });
}

function processLynchResults(roomId) {
  const room = rooms[roomId];
  if (!room) return;

  const voteCounts = {};
  Object.values(room.gameState.votes).forEach(suspectId => {
    if (suspectId && suspectId !== 'abstain') {
      voteCounts[suspectId] = (voteCounts[suspectId] || 0) + 1;
    }
  });

  let maxVotes = 0;
  let lynchTargetId = null;
  let isTie = false;

  for (const suspectId in voteCounts) {
    if (voteCounts[suspectId] > maxVotes) {
      maxVotes = voteCounts[suspectId];
      lynchTargetId = suspectId;
      isTie = false;
    } else if (voteCounts[suspectId] === maxVotes) {
      isTie = true;
    }
  }

  room.gameState.votes = {};

  if (isTie || !lynchTargetId) {
    const tieAnnouncement = 'تعادلت الأصوات أو امتنع الأغلبية عن التصويت! لم يتم إعدام أو نفي أحد هذا النهار.';
    room.gameState.announcement = tieAnnouncement;
    room.gameState.phase = 'day_reveal';

    io.to(roomId).emit('game_phase_changed', {
      phase: 'day_reveal',
      announcement: tieAnnouncement
    });

    io.to(roomId).emit('announcement_trigger', {
      text: tieAnnouncement,
      type: 'tie'
    });

    setTimeout(() => {
      room.gameState.round++;
      startNightPhase(roomId);
    }, 5000);
  } else {
    const target = room.players.find(p => p.id === lynchTargetId);
    if (target) {
      target.isAlive = false;
      target.deathReason = 'voted';
      const lynchAnnouncement = `قررت أغلبية الأصوات إبعاد اللاعب [${target.name}] من الغرفة بعد الشك فيه.`;
      room.gameState.announcement = lynchAnnouncement;

      io.to(roomId).emit('game_phase_changed', {
        phase: 'day_reveal',
        announcement: lynchAnnouncement
      });

      io.to(roomId).emit('announcement_trigger', {
        text: lynchAnnouncement,
        type: 'lynch'
      });

      setTimeout(() => {
        if (target.role === 'sheikh' && room.settings.sheikhAlQabilaEnabled) {
          room.gameState.phase = 'day_sheikh_retaliation';
          room.gameState.sheikhTargetPending = true;

          io.to(roomId).emit('game_phase_changed', {
            phase: 'day_sheikh_retaliation',
            announcement: `اللاعب [${target.name}] كان شيخ القبيلة! أمامه فرصة أخيرة الآن لسحب لاعب آخر للموت معه.`
          });

          io.to(roomId).emit('announcement_trigger', {
            text: `اللاعب المستبعد كان شيخ القبيلة! يا شيخ، اختر لاعباً يسقط معك للموت.`,
            type: 'sheikh_power'
          });
        } else {
          const winner = checkWinConditions(room);
          if (winner) {
            endGame(roomId, winner);
          } else {
            room.gameState.round++;
            startNightPhase(roomId);
          }
        }
      }, 5000);
    }
  }
}

async function endGame(roomId, winner) {
  const room = rooms[roomId];
  if (!room) return;

  clearInterval(roomTimers[roomId]);
  room.gameState.phase = 'gameover';
  room.gameState.winner = winner;

  const text = winner === 'mafia' 
    ? 'انتهت اللعبة! انتصرت عصابة المافيا وقضت على أمن المدينة.' 
    : 'انتهت اللعبة! انتصر المواطنون الشرفاء ونجحوا في تطهير المدينة من المافيا.';

  room.gameState.announcement = text;

  io.to(roomId).emit('game_phase_changed', {
    phase: 'gameover',
    winner,
    announcement: text
  });

  io.to(roomId).emit('announcement_trigger', {
    text: text,
    type: 'gameover_' + winner
  });

  // تحديث قاعدة البيانات في الخلفية لحظة انتهاء الجولة لجميع اللاعبين المشاركين
  await updatePlayersStatsInDatabase(room.players, winner);
}

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
