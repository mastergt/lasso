import {
  BadRequestException,
  ConflictException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { LoggerService } from '../logger/logger.service';
import { DbService } from '../db/db.service';
import { FrontProfile, Profile } from './profiles.interface';
import { Stream } from '../streams/stream.interface';
import { MediaPolicy, parseProfileParams } from '../streams/media-policy';

@Injectable()
export class ProfilesService {
  constructor(
    _logger: LoggerService,
    private readonly db: DbService,
    @Optional() private readonly mediaPolicy: MediaPolicy = new MediaPolicy(),
  ) {}
  public async findProfile(name: string): Promise<Profile> {
    this.validateName(name);
    const profiles: Profile[] = await this.findProfiles();
    const profile: Profile = profiles.find((p) => p.name === name);
    return profile;
  }
  public async findProfiles(): Promise<Profile[]> {
    const profiles: Profile[] = await this.db.storage.getData('/profiles');
    return profiles;
  }
  public convertProfileF2B(front: FrontProfile): Profile {
    this.validateName(front?.name);
    if (typeof front.params !== 'string' || !front.params.trim()) {
      throw new BadRequestException('Не заданы параметры профиля FFmpeg');
    }
    const profile: Profile = {
      name: front.name,
      params: parseProfileParams(front.params),
    };
    if (front.command) profile.command = front.command;
    return profile;
  }
  public convertProfileB2F(profile: Profile): FrontProfile {
    const front: FrontProfile = {
      name: profile.name,
      params: profile.params
        .map((param) =>
          !param || /\s|["'\\]/.test(param)
            ? "'" + param.replace(/'/g, "'\\''") + "'"
            : param,
        )
        .join(' '),
    };
    if (profile.command) front.command = profile.command;
    return front;
  }
  public async getProfileNames(): Promise<string[]> {
    const profiles = await this.findProfiles();
    return profiles.map((p) => p.name);
  }
  public async saveProfile(profile: Profile): Promise<boolean> {
    this.validateProfile(profile);
    return this.db.mutations.run(async () => {
      const profiles = await this.findProfiles();
      const index = profiles.findIndex((row) => row.name === profile.name);
      if (index < 0) return false;
      const current = profiles[index];
      const updated = { ...current, ...profile };
      const streams: Stream[] = await this.db.storage.getData('/streams');
      for (const used of streams.filter(
        (stream) => stream.ffmpegProfile === updated.name,
      ))
        this.mediaPolicy.arguments(
          updated,
          used.inputs[0]?.uri,
          used.output,
          used.httpEnabled,
        );
      await this.db.storage.push(`/profiles[${index}]`, updated, true);
      Object.assign(current, updated);
      return true;
    });
  }
  public async createProfile(profile: Profile): Promise<boolean> {
    this.validateProfile(profile);
    return this.db.mutations.run(async () => {
      const profiles = await this.findProfiles();
      if (profiles.some((row) => row.name === profile.name)) {
        throw new ConflictException('Профиль с таким именем уже существует');
      }
      await this.db.storage.push('/profiles[]', profile);
      return true;
    });
  }
  public async deteleProfile(name: string): Promise<boolean> {
    this.validateName(name);
    return this.db.mutations.run(async () => {
      const profiles = await this.findProfiles();
      const index = profiles.findIndex((row) => row.name === name);
      if (index < 0) return false;
      const streams: Stream[] = await this.db.storage.getData('/streams');
      const dependents = streams.filter(
        (stream) => stream.ffmpegProfile === name,
      );
      if (dependents.length > 0) {
        throw new ConflictException(
          `Профиль используется потоками: ${dependents.map((stream) => `${stream.number} (${stream.name})`).join(', ')}`,
        );
      }
      await this.db.storage.delete(`/profiles[${index}]`);
      return true;
    });
  }
  private validateName(name: string): void {
    if (typeof name !== 'string' || !name.trim()) {
      throw new BadRequestException('Не задано имя профиля FFmpeg');
    }
  }
  private validateProfile(profile: Profile): void {
    this.validateName(profile?.name);
    if (
      !Array.isArray(profile.params) ||
      profile.params.length === 0 ||
      profile.params.some((param) => typeof param !== 'string')
    ) {
      throw new BadRequestException('Не заданы параметры профиля FFmpeg');
    }
    this.mediaPolicy.validateProfile(profile);
  }
}
