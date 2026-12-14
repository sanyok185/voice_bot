// Одноразове підключення бота до Telegram: відкрий https://АДРЕСА/api/setup?key=BOT_SECRET
const { tg } = require('./_lib');

module.exports = async (req, res) => {
  const secret = process.env.BOT_SECRET;
  if (!secret || req.query.key !== secret) return res.status(401).send('Невірний key');

  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const webhook = await tg('setWebhook', {
    url: `https://${host}/api/bot`,
    secret_token: secret,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  });
  const commands = await tg('setMyCommands', { commands: [{ command: 'start', description: 'Як користуватися' }] });
  const description = await tg('setMyDescription', {
    description: 'Перетворюю голосові, кружечки й аудіо на текст. Просто надішли або перешли голосове 🎙',
  });

  res.status(200).json({ webhook, commands, description });
};
