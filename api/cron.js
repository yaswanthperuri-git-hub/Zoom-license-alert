const ZOOM_ACCOUNT_ID = process.env.ZOOM_ACCOUNT_ID;
const ZOOM_CLIENT_ID = process.env.ZOOM_CLIENT_ID;
const ZOOM_CLIENT_SECRET = process.env.ZOOM_CLIENT_SECRET;
const SLACK_URL = process.env.SLACK_WEBHOOK_URL;
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

const SNAPSHOT_VERSION = 2;
const MAX_ALERTS_PER_RUN = 5;

async function getZoomToken() {
  const res = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${ZOOM_ACCOUNT_ID}`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${Buffer.from(`${ZOOM_CLIENT_ID}:${ZOOM_CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  });
  const data = await res.json();
  return data.access_token;
}

async function getAllUsers(token) {
  let users = [];
  let nextPageToken = '';
  do {
    const url = `https://api.zoom.us/v2/users?page_size=300&status=active${nextPageToken ? `&next_page_token=${nextPageToken}` : ''}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json();
    users = users.concat(data.users || []);
    nextPageToken = data.next_page_token || '';
  } while (nextPageToken);
  return users;
}

async function getUserSettings(token, userId) {
  const res = await fetch(`https://api.zoom.us/v2/users/${userId}/settings`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  if (!res.ok || !data.feature) {
    console.log(`Settings error for ${userId}:`, JSON.stringify(data).slice(0, 200));
    return null;
  }
  return data;
}

async function redisGet(key) {
  try {
    const res = await fetch(`${UPSTASH_URL}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
    });
    const data = await res.json();
    return data.result ? JSON.parse(data.result) : null;
  } catch (e) {
    return null;
  }
}

async function redisSet(key, value) {
  try {
    await fetch(`${UPSTASH_URL}/set/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(JSON.stringify(value))
    });
  } catch (e) {
    console.log('Redis set error:', e.message);
  }
}

async function sendSlackAlert(name, email, updateText) {
  const timeStr = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric',
    year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true
  });
  await fetch(SLACK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      blocks: [{
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `<!here> *Zoom License Changed*\n*Account Name:* ${name}\n*Account Email:* ${email}\n*Update:* ${updateText}\n*Time:* ${timeStr}`
        }
      }]
    })
  });
}

module.exports = async function handler(req, res) {
  try {
    const token = await getZoomToken();
    if (!token) return res.status(500).send('Token error');

    const users = await getAllUsers(token);
    let alerts = 0;

    for (const user of users) {
      const settings = await getUserSettings(token, user.id);
      if (!settings) continue; // never save or compare on failed calls

      const name = `${user.first_name} ${user.last_name}`;
      const email = user.email;
      const f = settings.feature;

      const current = {
        v: SNAPSHOT_VERSION,
        webinar: f.webinar === true,
        webinar_capacity: f.webinar_capacity || 0,
        large_meeting: f.large_meeting === true,
        large_meeting_capacity: f.large_meeting_capacity || 0
      };

      const key = `zoom_license_v2_${user.id}`;
      const previous = await redisGet(key);

      if (previous && previous.v === SNAPSHOT_VERSION) {
        const changes = [];

        if (!previous.large_meeting && current.large_meeting) {
          changes.push(`Large Meeting license (${current.large_meeting_capacity} capacity) has been added`);
        } else if (previous.large_meeting && !current.large_meeting) {
          changes.push(`Large Meeting license has been removed. No license has been mapped`);
        } else if (previous.large_meeting && current.large_meeting &&
                   previous.large_meeting_capacity !== current.large_meeting_capacity) {
          changes.push(`Large Meeting capacity changed from ${previous.large_meeting_capacity} to ${current.large_meeting_capacity}`);
        }

        if (!previous.webinar && current.webinar) {
          changes.push(`Webinar license (${current.webinar_capacity} capacity) has been added`);
        } else if (previous.webinar && !current.webinar) {
          changes.push(`Webinar license has been removed. No license has been mapped`);
        } else if (previous.webinar && current.webinar &&
                   previous.webinar_capacity !== current.webinar_capacity) {
          changes.push(`Webinar capacity changed from ${previous.webinar_capacity} to ${current.webinar_capacity}`);
        }

        if (changes.length > 0) {
          if (alerts < MAX_ALERTS_PER_RUN) {
            await sendSlackAlert(name, email, changes.join('\n'));
            alerts++;
          } else {
            console.log(`Alert cap reached, skipped ${email}`);
          }
        }
      } else {
        console.log(`Baseline saved for ${email}`);
      }

      await redisSet(key, current);
    }

    console.log(`Cron completed. Alerts sent: ${alerts}`);
    res.status(200).send('Cron completed');
  } catch (err) {
    console.error('Cron error:', err);
    res.status(500).send('Error');
  }
};
