import fetch from "node-fetch";
import cheerio from 'cheerio';
import { log } from './utils.js';
import { getBaseUri } from './config.js';

const MONTHS_EN = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

function pad(value) {
  return String(value).padStart(2, '0');
}

function parseEnglishDate(text) {
  if (!text) return null;
  const normalized = String(text).replace(/\s+/g, ' ').trim();
  const match = normalized.match(
    /(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})|([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/
  );
  if (!match) return null;

  let day;
  let monthName;
  let year;
  if (match[1]) {
    day = Number(match[1]);
    monthName = match[2];
    year = Number(match[3]);
  } else {
    monthName = match[4];
    day = Number(match[5]);
    year = Number(match[6]);
  }

  const month = MONTHS_EN[monthName.toLowerCase()];
  if (!month || !day || !year) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

// Common headers
const COMMON_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/109.0.0.0 Safari/537.36',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Cache-Control': 'no-store'
};

export class VisaHttpClient {
  constructor(countryCode, email, password) {
    this.baseUri = getBaseUri(countryCode);
    this.email = email;
    this.password = password;
  }

  // Public API methods
  async login() {
    log('Logging in');

    const anonymousHeaders = await this._anonymousRequest(`${this.baseUri}/users/sign_in`)
      .then(response => this._extractHeaders(response));

    const loginData = {
      'utf8': '✓',
      'user[email]': this.email,
      'user[password]': this.password,
      'policy_confirmed': '1',
      'commit': 'Sign In'
    };

    const res = await this._submitForm(`${this.baseUri}/users/sign_in`, anonymousHeaders, loginData);
    const html = await res.text();

    if (/invalid email or password/i.test(html) || /user\[email\]/.test(html) && /user\[password\]/.test(html)) {
      throw new Error('LOGIN_INVALID');
    }

    this.lastLoginHtml = html;

    return {
      ...anonymousHeaders,
      Cookie: this._extractRelevantCookies(res)
    };
  }

  parseAccountHtml(html) {
    const $ = cheerio.load(html);
    const applications = [];

    $('.application').each((_, el) => {
      const block = $(el);
      const blockHtml = block.html() || '';
      const scheduleMatch = blockHtml.match(/schedule\/(\d+)/);
      const consularText = block.find('.consular-appt').text() || block.text();
      applications.push({
        scheduleId: scheduleMatch ? scheduleMatch[1] : null,
        currentDate: parseEnglishDate(consularText),
      });
    });

    if (applications.length === 0) {
      const pageText = $.text();
      const consular = $('.consular-appt').text() || pageText;
      const scheduleMatch = html.match(/schedule\/(\d+)/);
      const currentDate = parseEnglishDate(consular);
      if (currentDate || scheduleMatch) {
        applications.push({
          scheduleId: scheduleMatch ? scheduleMatch[1] : null,
          currentDate,
        });
      }
    }

    return applications;
  }

  async getAccountInfo(headers, preferredScheduleId, { refresh = false } = {}) {
    if (refresh) {
      this.lastLoginHtml = null;
    }

    let applications = this.parseAccountHtml(this.lastLoginHtml || '');

    if (applications.length === 0) {
      const res = await fetch(`${this.baseUri}/groups`, { headers });
      const html = await res.text();
      if (/user\[email\]/.test(html) && /user\[password\]/.test(html)) {
        throw new Error('LOGIN_REQUIRED');
      }
      applications = this.parseAccountHtml(html);
    }

    if (applications.length === 0) {
      const res = await fetch(this.baseUri, { headers });
      const html = await res.text();
      applications = this.parseAccountHtml(html);
    }

    const preferred = preferredScheduleId
      ? applications.find((item) => item.scheduleId === String(preferredScheduleId))
      : null;
    const chosen = preferred || applications[0] || {};
    const scheduleId = chosen.scheduleId || preferredScheduleId || null;

    return {
      scheduleId: scheduleId || null,
      currentDate: chosen.currentDate || null,
      remainingAttempts: null,
      maxAttempts: null,
      applications,
    };
  }

  parseRescheduleLimit(html) {
    const text = String(html);
    if (
      /maximum allowable number of appointment cancellations/i.test(text) ||
      /operation prohibited/i.test(text)
    ) {
      const maxMatch = text.match(/maximum number of (\d+)\s+cancellations?\/reschedules?/i);
      return {
        remaining: 0,
        max: maxMatch ? Number(maxMatch[1]) : 3,
      };
    }

    const remainingMatch = text.match(/You have (\d+) remaining attempt/i);
    const maxMatch = text.match(/maximum number of (\d+)\s+cancellations?\/reschedules?/i);
    return {
      remaining: remainingMatch ? Number(remainingMatch[1]) : null,
      max: maxMatch ? Number(maxMatch[1]) : null,
    };
  }

  async getRescheduleLimit(headers, scheduleId) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment`;
    const res = await fetch(url, { headers });
    const html = await res.text();

    if (res.status === 404) {
      throw new Error('SCHEDULE_INVALID');
    }
    if (/user\[email\]/.test(html) && /user\[password\]/.test(html)) {
      throw new Error('LOGIN_REQUIRED');
    }

    return this.parseRescheduleLimit(html);
  }

  async listFacilityIds(headers, scheduleId) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment`;
    const res = await fetch(url, { headers });
    const html = await res.text();

    if (res.status === 404) {
      throw new Error('SCHEDULE_INVALID');
    }

    if (/user\[email\]/.test(html) && /user\[password\]/.test(html)) {
      throw new Error('LOGIN_REQUIRED');
    }

    const $ = cheerio.load(html);
    const ids = new Set();
    $('select option').each((_, el) => {
      const value = $(el).attr('value');
      if (value && /^\d+$/.test(value)) ids.add(value);
    });

    return [...ids];
  }

  async checkAvailableDate(headers, scheduleId, facilityId) {
    const appointmentUrl = `${this.baseUri}/schedule/${scheduleId}/appointment`;
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/days/${facilityId}.json?appointments[expedite]=false`;

    return this._jsonRequest(url, {
      ...headers,
      Referer: appointmentUrl,
    }).then((data) => {
      if (!Array.isArray(data)) {
        throw new Error('FACILITY_INVALID');
      }
      return data.map(item => item.date);
    });
  }

  async checkAvailableTime(headers, scheduleId, facilityId, date) {
    const appointmentUrl = `${this.baseUri}/schedule/${scheduleId}/appointment`;
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment/times/${facilityId}.json?date=${date}&appointments[expedite]=false`;

    return this._jsonRequest(url, {
      ...headers,
      Referer: appointmentUrl,
    }).then((data) => {
      const times = data?.['business_times'] || data?.['available_times'] || [];
      return Array.isArray(times) ? times[0] || null : null;
    });
  }

  /**
   * Posts the reschedule form and reads the response back: AIS answers 200 with an
   * error page when it refuses, so the HTTP status alone means nothing here.
   * Returns { ok, blocked, loggedOut, status } — never a bare "sent it" boolean.
   */
  async book(headers, scheduleId, facilityId, date, time) {
    const url = `${this.baseUri}/schedule/${scheduleId}/appointment`;

    const bookingHeaders = await this._anonymousRequest(url, headers)
      .then(response => this._extractHeaders(response));

    const bookingData = {
      'utf8': '✓',
      'authenticity_token': bookingHeaders['X-CSRF-Token'],
      'confirmed_limit_message': '1',
      'use_consulate_appointment_capacity': 'true',
      'appointments[consulate_appointment][facility_id]': facilityId,
      'appointments[consulate_appointment][date]': date,
      'appointments[consulate_appointment][time]': time,
      'appointments[asc_appointment][facility_id]': '',
      'appointments[asc_appointment][date]': '',
      'appointments[asc_appointment][time]': ''
    };

    const res = await this._submitFormWithRedirect(url, bookingHeaders, bookingData);
    const html = await res.text();

    const blocked = /maximum allowable number of appointment cancellations/i.test(html)
      || /operation prohibited/i.test(html);
    const loggedOut = /user\[email\]/.test(html) && /user\[password\]/.test(html);

    // Only hard refusals are judged here. Whether the appointment actually moved is
    // decided by re-reading the account page, not by guessing from this HTML.
    return {
      ok: res.ok && !blocked && !loggedOut,
      blocked,
      loggedOut,
      status: res.status,
    };
  }

  // Private request methods
  async _anonymousRequest(url, headers = {}) {
    return fetch(url, {
      headers: {
        "User-Agent": "",
        "Accept": "*/*",
        "Accept-Encoding": "gzip, deflate, br",
        "Connection": "keep-alive",
        ...headers
      }
    });
  }

  async _jsonRequest(url, headers = {}) {
    const response = await fetch(url, {
      headers: {
        ...headers,
        "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest"
      },
      cache: "no-store"
    });

    const text = await response.text();

    if (response.status === 404) {
      throw new Error('CALENDAR_BUSY');
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch {
      if (/user\[email\]/.test(text) || /sign in/i.test(text)) {
        throw new Error('LOGIN_REQUIRED');
      }
      throw new Error('CALENDAR_BUSY');
    }

    return this._handleErrors(data);
  }

  async _submitForm(url, headers = {}, formData = {}) {
    return fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
      },
      body: new URLSearchParams(formData)
    });
  }

  async _submitFormWithRedirect(url, headers = {}, formData = {}) {
    return fetch(url, {
      method: "POST",
      redirect: "follow",
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(formData)
    });
  }

  // Private utility methods
  async _extractHeaders(res) {
    const cookies = this._extractRelevantCookies(res);
    const html = await res.text();
    const $ = cheerio.load(html);
    const csrfToken = $('meta[name="csrf-token"]').attr('content');

    return {
      ...COMMON_HEADERS,
      "Cookie": cookies,
      "X-CSRF-Token": csrfToken,
      "Referer": this.baseUri,
      "Referrer-Policy": "strict-origin-when-cross-origin"
    };
  }

  _extractRelevantCookies(res) {
    const raw = res.headers.get('set-cookie');
    if (!raw) {
      throw new Error('LOGIN_REQUIRED');
    }
    const parsedCookies = this._parseCookies(raw);
    if (!parsedCookies._yatri_session) {
      throw new Error('LOGIN_REQUIRED');
    }
    return `_yatri_session=${parsedCookies['_yatri_session']}`;
  }

  _parseCookies(cookies) {
    const parsedCookies = {};
    if (!cookies) return parsedCookies;

    String(cookies).split(';').map(c => c.trim()).forEach(c => {
      const [name, value] = c.split('=', 2);
      if (name) parsedCookies[name] = value;
    });

    return parsedCookies;
  }

  _handleErrors(response) {
    const errorMessage = response && response.error;

    if (errorMessage) {
      if (/sign in|sign up/i.test(String(errorMessage))) {
        throw new Error('LOGIN_REQUIRED');
      }
      throw new Error(errorMessage);
    }

    return response;
  }
}
