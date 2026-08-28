import { VisaHttpClient } from './client.js';
import { log } from './utils.js';

export class Bot {
  constructor(config, options = {}) {
    this.config = config;
    this.dryRun = options.dryRun || false;
    this.client = new VisaHttpClient(this.config.countryCode, this.config.email, this.config.password);
  }

  async initialize() {
    log('Initializing visa bot...');
    return await this.client.login();
  }

  /**
   * Books one specific date. Date selection lives in the worker (lib/dates.js
   * filterWindow) — this class must never pick a date on its own, or the caller's
   * search window stops being enforced.
   *
   * Returns { booked, reason, blocked, dryRun }. `booked: true` means AIS accepted
   * the POST; the caller still has to confirm the appointment actually moved.
   */
  async bookAppointment(sessionHeaders, date) {
    const time = await this.client.checkAvailableTime(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId,
      date
    );

    if (!time) {
      log(`no available time slots for date ${date}`);
      return { booked: false, reason: 'no_time' };
    }

    if (this.dryRun) {
      log(`[DRY RUN] Would book appointment at ${date} ${time} (not actually booking)`);
      return { booked: true, dryRun: true, time };
    }

    const result = await this.client.book(
      sessionHeaders,
      this.config.scheduleId,
      this.config.facilityId,
      date,
      time
    );

    if (result.blocked) {
      log(`reschedule refused by AIS (limit reached) for ${date} ${time}`);
      return { booked: false, reason: 'blocked', blocked: true };
    }

    if (result.loggedOut) {
      throw new Error('LOGIN_REQUIRED');
    }

    if (!result.ok) {
      log(`booking POST for ${date} ${time} answered ${result.status}`);
      return { booked: false, reason: 'rejected', status: result.status };
    }

    log(`submitted booking for ${date} ${time}`);
    return { booked: true, time };
  }
}
