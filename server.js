// backend/server.js
const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const { PrismaClient } = require('@prisma/client');
const cors = require('cors');

const prisma = new PrismaClient();
const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    methods: ['GET', 'POST']
  }
});

const CONFIG = {
  BASE_POINTS: 100,
  BLUFF_POINT: 50,
  VOTE_THRESHOLD: 300,
  MAX_JOKERS: 4,
  DEFAULT_JOKERS: 1,
  VOTE_DURATION_SEC: 12,
  ANSWER_TIMEOUT_SEC: 20
};

app.use(cors());
app.use(express.json());

// Generate unique room code
function generateCode() {
  return Math.random().toString(36).substring(2, 7).toUpperCase();
}

// Create match
app.post('/match/create', async (req, res) => {
  try {
    const { quizTitle, hostName, joker_count = 1 } = req.body;
    
    const code = generateCode();
    const match = await prisma.match.create({
      data: {
        code,
        quizTitle,
        hostName,
        joker_count: Math.min(joker_count, CONFIG.MAX_JOKERS)
      }
    });

    res.json({ success: true, match });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Join match
app.post('/match/:code/join', async (req, res) => {
  try {
    const { code } = req.params;
    const { username } = req.body;

    const match = await prisma.match.findUnique({
      where: { code },
      include: { players: true }
    });

    if (!match) {
      return res.status(404).json({ success: false, error: 'Match not found' });
    }

    if (match.startedAt) {
      return res.status(400).json({ success: false, error: 'Match already started' });
    }

    const player = await prisma.player.create({
      data: {
        matchId: match.id,
        username
      }
    });

    res.json({ success: true, player, matchId: match.id });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get match state
app.get('/match/:code/state', async (req, res) => {
  try {
    const { code } = req.params;
    
    const match = await prisma.match.findUnique({
      where: { code },
      include: {
        players: true,
        questions: {
          orderBy: { orderIndex: 'asc' }
        }
      }
    });

    if (!match) {
      return res.status(404).json({ success: false, error: 'Match not found' });
    }

    res.json({ success: true, match });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Add questions to match
app.post('/match/:code/questions', async (req, res) => {
  try {
    const { code } = req.params;
    const { questions } = req.body;

    const match = await prisma.match.findUnique({ where: { code } });
    if (!match) {
      return res.status(404).json({ success: false, error: 'Match not found' });
    }

    const createdQuestions = await Promise.all(
      questions.map((q, index) =>
        prisma.matchQuestion.create({
          data: {
            matchId: match.id,
            question_text: q.question_text,
            option_a: q.option_a,
            option_b: q.option_b,
            option_c: q.option_c,
            option_d: q.option_d,
            correct_option: q.correct_option,
            orderIndex: index
          }
        })
      )
    );

    res.json({ success: true, questions: createdQuestions });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Start match
app.post('/match/:code/start', async (req, res) => {
  try {
    const { code } = req.params;

    const match = await prisma.match.findUnique({
      where: { code },
      include: { players: true }
    });

    if (!match) {
      return res.status(404).json({ success: false, error: 'Match not found' });
    }

    // Assign jokers randomly
    const players = match.players;
    const jokerCount = Math.min(match.joker_count, players.length - 1);
    const shuffled = [...players].sort(() => 0.5 - Math.random());
    const jokerIds = shuffled.slice(0, jokerCount).map(p => p.id);

    await Promise.all(
      jokerIds.map(id =>
        prisma.player.update({
          where: { id },
          data: { role: 'JOKER' }
        })
      )
    );

    const updatedMatch = await prisma.match.update({
      where: { code },
      data: { startedAt: new Date() },
      include: { players: true, questions: true }
    });

    io.to(code).emit('match_started', { match: updatedMatch });

    res.json({ success: true, match: updatedMatch });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Socket.io events
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  socket.on('join_match', async ({ matchCode, playerId }) => {
    try {
      socket.join(matchCode);

      const match = await prisma.match.findUnique({
        where: { code: matchCode },
        include: { players: true }
      });

      if (playerId) {
        await prisma.player.update({
          where: { id: playerId },
          data: { connected: true }
        });
      }

      io.to(matchCode).emit('player_joined', { players: match.players });
    } catch (error) {
      console.error('Join match error:', error);
    }
  });

  socket.on('submit_answer', async ({ playerId, questionId, selected_option }) => {
    try {
      const player = await prisma.player.findUnique({
        where: { id: playerId },
        include: { match: true }
      });

      const question = await prisma.matchQuestion.findUnique({
        where: { id: questionId }
      });

      const is_correct = selected_option === question.correct_option;

      await prisma.answer.create({
        data: {
          playerId,
          questionId,
          selected_option,
          is_correct
        }
      });

      socket.emit('answer_submitted', { success: true });
    } catch (error) {
      console.error('Submit answer error:', error);
    }
  });

  socket.on('question_started', ({ matchCode, question, index }) => {
    io.to(matchCode).emit('question_started', { question, index });
  });

  socket.on('end_question', async ({ matchCode, questionId }) => {
    try {
      const match = await prisma.match.findUnique({
        where: { code: matchCode },
        include: { players: true }
      });

      const question = await prisma.matchQuestion.findUnique({
        where: { id: questionId },
        include: { answers: true }
      });

      // Calculate scores
      const answersByOption = {};
      const jokerAnswers = [];

      for (const answer of question.answers) {
        const player = match.players.find(p => p.id === answer.playerId);
        
        if (!answersByOption[answer.selected_option]) {
          answersByOption[answer.selected_option] = [];
        }
        answersByOption[answer.selected_option].push(answer);

        if (player?.role === 'JOKER') {
          jokerAnswers.push(answer);
        }
      }

      // Update scores
      for (const answer of question.answers) {
        const player = match.players.find(p => p.id === answer.playerId);
        if (!player || player.eliminated) continue;

        let pointsToAdd = 0;

        if (answer.is_correct) {
          pointsToAdd = CONFIG.BASE_POINTS;
        }

        // Bluff mechanic
        if (player.role === 'JOKER') {
          const playersOnSameOption = answersByOption[answer.selected_option] || [];
          const fooledPlayers = playersOnSameOption.filter(a => {
            const p = match.players.find(pl => pl.id === a.playerId);
            return p && p.role === 'PLAYER';
          }).length;

          const jokersOnSameOption = jokerAnswers.filter(
            ja => ja.selected_option === answer.selected_option
          ).length;

          if (fooledPlayers > 0 && jokersOnSameOption > 0) {
            const bonusPoints = (fooledPlayers * CONFIG.BLUFF_POINT) / jokersOnSameOption;
            pointsToAdd += Math.floor(bonusPoints);
          }
        }

        await prisma.player.update({
          where: { id: player.id },
          data: { score: { increment: pointsToAdd } }
        });
      }

      const updatedPlayers = await prisma.player.findMany({
        where: { matchId: match.id },
        orderBy: { score: 'desc' }
      });

      io.to(matchCode).emit('round_results', {
        question,
        answers: question.answers,
        players: updatedPlayers
      });

      io.to(matchCode).emit('leaderboard_update', { players: updatedPlayers });

      // Check for joker vote trigger
      const jokers = updatedPlayers.filter(p => p.role === 'JOKER' && !p.eliminated);
      for (const joker of jokers) {
        if (joker.score >= CONFIG.VOTE_THRESHOLD) {
          io.to(matchCode).emit('start_joker_vote', {
            joker,
            duration: CONFIG.VOTE_DURATION_SEC
          });
          break;
        }
      }
    } catch (error) {
      console.error('End question error:', error);
    }
  });

  socket.on('joker_vote', async ({ matchCode, voterId, targetId, vote }) => {
    try {
      if (vote) {
        await prisma.jokerVote.create({
          data: {
            matchId: (await prisma.match.findUnique({ where: { code: matchCode } })).id,
            voterId,
            targetId
          }
        });
      }

      socket.emit('vote_recorded', { success: true });
    } catch (error) {
      console.error('Joker vote error:', error);
    }
  });

  socket.on('end_joker_vote', async ({ matchCode, targetId }) => {
    try {
      const match = await prisma.match.findUnique({
        where: { code: matchCode },
        include: { players: true, jokerVotes: true }
      });

      const votesForTarget = match.jokerVotes.filter(v => v.targetId === targetId);
      const activePlayers = match.players.filter(p => !p.eliminated && p.role === 'PLAYER');
      const threshold = Math.ceil(activePlayers.length / 2);

      if (votesForTarget.length >= threshold) {
        await prisma.player.update({
          where: { id: targetId },
          data: { eliminated: true }
        });

        const joker = match.players.find(p => p.id === targetId);
        io.to(matchCode).emit('joker_eliminated', { joker });
      } else {
        io.to(matchCode).emit('vote_failed', {
          message: 'Joker masih berkeliaran, pilih jawabanmu dengan bijak.'
        });
      }

      // Clear votes
      await prisma.jokerVote.deleteMany({
        where: { matchId: match.id }
      });
    } catch (error) {
      console.error('End joker vote error:', error);
    }
  });

  socket.on('end_match', async ({ matchCode }) => {
    try {
      const match = await prisma.match.findUnique({
        where: { code: matchCode },
        include: { players: true }
      });

      await prisma.match.update({
        where: { code: matchCode },
        data: { endedAt: new Date() }
      });

      const sortedPlayers = match.players
        .filter(p => !p.eliminated)
        .sort((a, b) => b.score - a.score);

      const winner = sortedPlayers[0];

      io.to(matchCode).emit('match_end', {
        winner,
        players: sortedPlayers,
        isJokerWin: winner?.role === 'JOKER'
      });
    } catch (error) {
      console.error('End match error:', error);
    }
  });

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
  });
});

const PORT = process.env.PORT || 4000;
httpServer.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});